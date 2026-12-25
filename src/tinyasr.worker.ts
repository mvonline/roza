import type { Language } from "./types";

const MODEL_CACHE_NAME = "roza-tinyasr-v1";
const HF_MODELS_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";
const VAD_FILE = "silero_vad.onnx";
const BEAM_WIDTH = 1; // Greedy full-context pass (~20% faster in WASM)

type ModelSpec = {
  file: string;
  lang: string;
  label: string;
  approxMb: number;
};

const LANGUAGE_MODELS: Record<Language, ModelSpec> = {
  "sv-SE": {
    file: "nl-sv-no-da-is-af.tzf",
    lang: "sv",
    label: "Swedish",
    approxMb: 38.3,
  },
  "en-US": {
    file: "en-ru-uk.tzf",
    lang: "en",
    label: "English",
    approxMb: 33.4,
  },
};

type TinyAsrExports = {
  memory: WebAssembly.Memory;
  tinyasr_alloc: (size: number) => number;
  tinyasr_dealloc: (ptr: number, size: number) => void;
  tinyasr_load: (
    modelPtr: number,
    modelLen: number,
    vadPtr: number,
    vadLen: number,
    errPtr: number,
    errLen: number,
  ) => number;
  tinyasr_clock: () => number;
  tinyasr_session_new: (
    modelsPtr: number,
    langPtr: number,
    clock: number,
    beam: number,
    flags: number,
    errPtr: number,
    errLen: number,
  ) => number;
  tinyasr_session_push: (sessionPtr: number, pcmPtr: number, len: number) => number;
  tinyasr_session_finish: (sessionPtr: number) => number;
  tinyasr_session_free: (sessionPtr: number) => void;
};

type TinyAsrWord = {
  text: string;
  join?: boolean;
  start?: number;
  end?: number;
};

type TinyAsrEvent =
  | { type: "partial"; open: TinyAsrWord[]; tail: TinyAsrWord[] }
  | { type: "commit"; words: TinyAsrWord[] }
  | { type: "replace"; words: TinyAsrWord[] };

type WorkerMessage =
  | { type: "start"; language: Language; wasmBaseUrl: string }
  | { type: "audio"; pcm: Float32Array }
  | { type: "stop" }
  | { type: "warmup"; language: Language; wasmBaseUrl: string };

let exportsRef: TinyAsrExports | null = null;
let vadBytes: Uint8Array | null = null;
const loadedModels = new Map<string, number>();
let activeSession = 0;
let committedWordCount = 0;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

function mem(): Uint8Array {
  return new Uint8Array(exportsRef!.memory.buffer);
}

function readCStr(ptr: number): string {
  if (!ptr) return "";
  const bytes = mem();
  let end = ptr;
  while (bytes[end]) end += 1;
  return decoder.decode(bytes.subarray(ptr, end));
}

function allocBytes(data: Uint8Array): [number, number] {
  const ptr = exportsRef!.tinyasr_alloc(data.length);
  mem().set(data, ptr);
  return [ptr, data.length];
}

function allocCStr(text: string): [number, number] {
  return allocBytes(encoder.encode(`${text}\0`));
}

function freeBytes([ptr, len]: [number, number]) {
  exportsRef!.tinyasr_dealloc(ptr, len);
}

function withPcm<T>(pcm: Float32Array, fn: (ptr: number) => T): T {
  const byteLen = pcm.length * 4;
  const ptr = exportsRef!.tinyasr_alloc(byteLen);
  new Float32Array(exportsRef!.memory.buffer, ptr, pcm.length).set(pcm);
  try {
    return fn(ptr);
  } finally {
    exportsRef!.tinyasr_dealloc(ptr, byteLen);
  }
}

function formatWords(words: TinyAsrWord[]): string {
  let out = "";
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!w?.text) continue;
    if (w.text === "\n" || w.text === "\n\n") {
      if (out && !out.endsWith(" ")) out += " ";
      continue;
    }
    if (out && !w.join && !out.endsWith(" ")) out += " ";
    out += w.text;
  }
  return out.replace(/\s+/g, " ").trim();
}

async function gunzipIfNeeded(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buf;
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser does not support gzip decompression required for offline speech models.");
  }
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

async function fetchCachedBytes(
  url: string,
  approxBytes: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const cache = typeof caches !== "undefined" ? await caches.open(MODEL_CACHE_NAME).catch(() => null) : null;
  if (cache) {
    const cached = await cache.match(url);
    if (cached) {
      return cached.arrayBuffer();
    }
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Could not download ${url} (HTTP ${response.status}).`);
  }

  const total = Number(response.headers.get("content-length")) || approxBytes;
  let buffer: ArrayBuffer;

  if (response.body && onProgress) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    onProgress(0, total);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
    buffer = await new Blob(chunks as BlobPart[]).arrayBuffer();
  } else {
    buffer = await response.arrayBuffer();
  }

  if (cache) {
    try {
      await cache.put(
        url,
        new Response(buffer.slice(0), {
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );
    } catch {
      // Cache quota exceeded or private browsing mode; continue in memory.
    }
  }

  return buffer;
}

async function pickWasmBytes(wasmBaseUrl: string): Promise<{ bytes: ArrayBuffer; relaxed: boolean }> {
  const base = wasmBaseUrl.endsWith("/") ? wasmBaseUrl : `${wasmBaseUrl}/`;
  try {
    const relaxedRes = await fetch(`${base}tinyasr-relaxed.wasm`);
    if (relaxedRes.ok) {
      const relaxedBytes = await relaxedRes.arrayBuffer();
      if (WebAssembly.validate(relaxedBytes)) {
        return { bytes: relaxedBytes, relaxed: true };
      }
    }
  } catch {
    // Fall back to standard SIMD128 build.
  }

  const stdRes = await fetch(`${base}tinyasr.wasm`);
  if (!stdRes.ok) {
    throw new Error(`Could not load TinyASR engine (HTTP ${stdRes.status}).`);
  }
  const stdBytes = await stdRes.arrayBuffer();
  if (!WebAssembly.validate(stdBytes)) {
    throw new Error("This browser does not support WebAssembly SIMD128 required for offline speech recognition.");
  }
  return { bytes: stdBytes, relaxed: false };
}

async function ensureEngine(wasmBaseUrl: string) {
  if (exportsRef && vadBytes) return;

  postMessage({ type: "status", message: "Loading offline speech engine…" });
  const [{ bytes: wasmBytes, relaxed }, vadCompressed] = await Promise.all([
    pickWasmBytes(wasmBaseUrl),
    fetchCachedBytes(`${HF_MODELS_BASE}${VAD_FILE}.gz`, 2_000_000),
  ]);

  const vadRaw = await gunzipIfNeeded(vadCompressed);
  vadBytes = new Uint8Array(vadRaw);

  const instance = await WebAssembly.instantiate(wasmBytes, {
    env: { now: () => performance.now() / 1000 },
  });
  exportsRef = instance.instance.exports as unknown as TinyAsrExports;
  postMessage({
    type: "event",
    event: `TinyASR WASM ready (${relaxed ? "Relaxed SIMD" : "SIMD128"})`,
  });
}

async function ensureModel(language: Language): Promise<{ ptr: number; spec: ModelSpec }> {
  const spec = LANGUAGE_MODELS[language];
  const existing = loadedModels.get(spec.file);
  if (existing) return { ptr: existing, spec };

  postMessage({
    type: "progress",
    percent: 0,
    message: `Downloading ${spec.label} speech model (~${Math.round(spec.approxMb)} MB)…`,
  });

  const compressed = await fetchCachedBytes(
    `${HF_MODELS_BASE}${spec.file}.gz`,
    Math.round(spec.approxMb * 1_000_000),
    (loaded, total) => {
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
      postMessage({
        type: "progress",
        percent,
        message: `Downloading ${spec.label} speech model (${(loaded / 1e6).toFixed(1)} / ${(total / 1e6).toFixed(1)} MB)…`,
      });
    },
  );

  postMessage({
    type: "progress",
    percent: 100,
    message: `Preparing ${spec.label} speech model…`,
  });

  const raw = await gunzipIfNeeded(compressed);
  const modelData = new Uint8Array(raw);
  const modelBuf = allocBytes(modelData);
  const vadBuf = allocBytes(vadBytes!);
  const errPtr = exportsRef!.tinyasr_alloc(256);
  mem()[errPtr] = 0;

  const modelPtr = exportsRef!.tinyasr_load(
    modelBuf[0],
    modelBuf[1],
    vadBuf[0],
    vadBuf[1],
    errPtr,
    256,
  );
  freeBytes(modelBuf);
  freeBytes(vadBuf);
  const errMsg = readCStr(errPtr);
  exportsRef!.tinyasr_dealloc(errPtr, 256);

  if (!modelPtr) {
    throw new Error(errMsg || `Could not initialize ${spec.label} speech model.`);
  }

  loadedModels.set(spec.file, modelPtr);
  postMessage({ type: "event", event: `TinyASR ${spec.label} model loaded` });
  return { ptr: modelPtr, spec };
}

function handleEventsJson(rawJson: string) {
  if (!rawJson) return;
  let events: TinyAsrEvent[];
  try {
    events = JSON.parse(rawJson) as TinyAsrEvent[];
  } catch {
    return;
  }

  for (const ev of events) {
    if (ev.type === "partial") {
      const text = formatWords([...(ev.open ?? []), ...(ev.tail ?? [])]);
      postMessage({ type: "interim", text });
    } else if (ev.type === "commit") {
      const words = ev.words ?? [];
      committedWordCount += words.length;
      const text = formatWords(words);
      if (text) {
        postMessage({ type: "final", text });
      }
      postMessage({ type: "interim", text: "" });
    } else if (ev.type === "replace") {
      const words = ev.words ?? [];
      if (words.length > committedWordCount) {
        const trailing = formatWords(words.slice(committedWordCount));
        committedWordCount = words.length;
        if (trailing) {
          postMessage({ type: "final", text: trailing });
        }
      }
      postMessage({ type: "interim", text: "" });
    }
  }
}

function finishSession() {
  if (!activeSession || !exportsRef) return;
  try {
    const json = readCStr(exportsRef.tinyasr_session_finish(activeSession));
    handleEventsJson(json);
  } finally {
    exportsRef.tinyasr_session_free(activeSession);
    activeSession = 0;
    committedWordCount = 0;
  }
}

self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  const msg = event.data;
  try {
    if (msg.type === "warmup") {
      await ensureEngine(msg.wasmBaseUrl);
      await ensureModel(msg.language);
      postMessage({ type: "warmed", language: msg.language });
      return;
    }

    if (msg.type === "start") {
      finishSession();
      await ensureEngine(msg.wasmBaseUrl);
      const { ptr, spec } = await ensureModel(msg.language);
      const langBuf = allocCStr(spec.lang);
      const errPtr = exportsRef!.tinyasr_alloc(512);
      mem()[errPtr] = 0;
      const session = exportsRef!.tinyasr_session_new(
        ptr,
        langBuf[0],
        exportsRef!.tinyasr_clock(),
        BEAM_WIDTH,
        0,
        errPtr,
        512,
      );
      freeBytes(langBuf);
      const errMsg = readCStr(errPtr);
      exportsRef!.tinyasr_dealloc(errPtr, 512);
      if (!session) {
        throw new Error(errMsg || "Could not start TinyASR recognition session.");
      }
      activeSession = session;
      committedWordCount = 0;
      postMessage({ type: "started", language: msg.language });
      return;
    }

    if (msg.type === "audio") {
      if (!activeSession || !exportsRef) return;
      const json = readCStr(
        withPcm(msg.pcm, (ptr) => exportsRef!.tinyasr_session_push(activeSession, ptr, msg.pcm.length)),
      );
      handleEventsJson(json);
      return;
    }

    if (msg.type === "stop") {
      finishSession();
      postMessage({ type: "stopped" });
    }
  } catch (error) {
    postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
