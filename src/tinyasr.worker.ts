import type { Language } from "./types";

const MODEL_CACHE_NAME = "roza-tinyasr-v1";
const HF_MODELS_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";
const VAD_FILE = "silero_vad.onnx";
const BEAM_WIDTH = 1; // Greedy full-context pass (~20% faster in WASM)
const SAMPLE_RATE = 16000;
const SESSION_ROTATE_SOFT_SAMPLES = 28 * SAMPLE_RATE; // Rotate cleanly at next boundary after 28s
const SESSION_ROTATE_HARD_SAMPLES = 34 * SAMPLE_RATE; // Force rotate by 34s to bound WASM RAM
const MIN_SENTENCE_WORDS = 6;
const MIN_SENTENCE_CHARS = 35;
const MAX_SEGMENT_WORDS = 36;
const MAX_SEGMENT_CHARS = 240;
const SILENCE_FLUSH_MS = 2400;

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
  "fa-IR": {
    file: "fa.tzf",
    lang: "fa",
    label: "Persian",
    approxMb: 35.8,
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
  tinyasr_free: (modelsPtr: number) => void;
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
let activeModelFile: string | null = null;
let activeModelPtr = 0;
let activeLangCode = "";
let activeSession = 0;
let sessionSamples = 0;
let flushedWordCount = 0;
let pendingWords: TinyAsrWord[] = [];
let latestPartialWords: TinyAsrWord[] = [];
let silenceTimer: ReturnType<typeof setTimeout> | null = null;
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
    const blob = new Blob(chunks as BlobPart[]);
    chunks.length = 0;
    buffer = await blob.arrayBuffer();
  } else {
    buffer = await response.arrayBuffer();
  }

  if (cache) {
    try {
      await cache.put(
        url,
        new Response(buffer, {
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
  if (activeModelFile === spec.file && activeModelPtr) {
    return { ptr: activeModelPtr, spec };
  }

  // Keep only one language model in WASM memory at a time to bound RAM usage on mobile.
  if (activeModelPtr && exportsRef) {
    exportsRef.tinyasr_free(activeModelPtr);
    activeModelPtr = 0;
    activeModelFile = null;
  }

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

  activeModelFile = spec.file;
  activeModelPtr = modelPtr;
  postMessage({ type: "event", event: `TinyASR ${spec.label} model loaded` });
  return { ptr: modelPtr, spec };
}

function clearSilenceTimer() {
  if (silenceTimer !== null) {
    clearTimeout(silenceTimer);
    silenceTimer = null;
  }
}

function endsWithSentencePunctuation(text: string): boolean {
  return /[.!?؟。…]["'”’)\]]*$/.test(text.trim());
}

function emitCurrentInterim() {
  const combined = formatWords([...pendingWords, ...latestPartialWords]);
  postMessage({ type: "interim", text: combined });
}

function flushPendingWords() {
  clearSilenceTimer();
  if (!pendingWords.length) return;
  const text = formatWords(pendingWords);
  flushedWordCount += pendingWords.length;
  pendingWords = [];
  if (text) {
    postMessage({ type: "final", text });
  }
  emitCurrentInterim();
}

function maybeFlushPending(force = false) {
  if (!pendingWords.length) return;
  const text = formatWords(pendingWords);
  const wordCount = pendingWords.length;

  const isCompleteSentence =
    endsWithSentencePunctuation(text) &&
    (wordCount >= MIN_SENTENCE_WORDS || text.length >= MIN_SENTENCE_CHARS);
  const isLongEnough =
    wordCount >= MAX_SEGMENT_WORDS || text.length >= MAX_SEGMENT_CHARS;

  if (force || isCompleteSentence || isLongEnough) {
    flushPendingWords();
    return;
  }

  // Schedule a silence-based flush only when no active partial speech is trailing.
  clearSilenceTimer();
  if (!latestPartialWords.length) {
    silenceTimer = setTimeout(() => {
      if (pendingWords.length && !latestPartialWords.length) {
        flushPendingWords();
      }
    }, SILENCE_FLUSH_MS);
  }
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
      latestPartialWords = [...(ev.open ?? []), ...(ev.tail ?? [])];
      if (latestPartialWords.length) {
        clearSilenceTimer();
      } else if (pendingWords.length) {
        maybeFlushPending(false);
      }
      emitCurrentInterim();
    } else if (ev.type === "commit") {
      const words = ev.words ?? [];
      if (words.length) {
        pendingWords.push(...words);
      }
      latestPartialWords = [];
      maybeFlushPending(false);
      emitCurrentInterim();
    } else if (ev.type === "replace") {
      const words = ev.words ?? [];
      if (words.length > flushedWordCount) {
        pendingWords = words.slice(flushedWordCount);
      }
      latestPartialWords = [];
      maybeFlushPending(false);
      emitCurrentInterim();
    }
  }
}

function openSession(modelPtr: number, langCode: string) {
  const langBuf = allocCStr(langCode);
  const errPtr = exportsRef!.tinyasr_alloc(512);
  mem()[errPtr] = 0;
  const session = exportsRef!.tinyasr_session_new(
    modelPtr,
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
  activeLangCode = langCode;
  sessionSamples = 0;
  flushedWordCount = 0;
  pendingWords = [];
  latestPartialWords = [];
}

function finishSession() {
  clearSilenceTimer();
  if (!activeSession || !exportsRef) {
    sessionSamples = 0;
    pendingWords = [];
    latestPartialWords = [];
    flushedWordCount = 0;
    return;
  }
  try {
    const json = readCStr(exportsRef.tinyasr_session_finish(activeSession));
    handleEventsJson(json);
    flushPendingWords();
  } finally {
    exportsRef.tinyasr_session_free(activeSession);
    activeSession = 0;
    sessionSamples = 0;
    flushedWordCount = 0;
    pendingWords = [];
    latestPartialWords = [];
    postMessage({ type: "interim", text: "" });
  }
}

function rotateSession() {
  if (!activeSession || !activeModelPtr || !activeLangCode) return;
  const seconds = Math.round(sessionSamples / SAMPLE_RATE);
  finishSession();
  openSession(activeModelPtr, activeLangCode);
  postMessage({
    type: "event",
    event: `TinyASR session reset after ${seconds}s to free memory`,
  });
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
      openSession(ptr, spec.lang);
      postMessage({ type: "started", language: msg.language });
      return;
    }

    if (msg.type === "audio") {
      if (!activeSession || !exportsRef) {
        postMessage({ type: "ack" });
        return;
      }
      sessionSamples += msg.pcm.length;
      const json = readCStr(
        withPcm(msg.pcm, (ptr) => exportsRef!.tinyasr_session_push(activeSession, ptr, msg.pcm.length)),
      );
      handleEventsJson(json);

      // Periodically recycle the TinyASR session (~30s) so WASM audio/decoder buffers are freed.
      const softReady =
        sessionSamples >= SESSION_ROTATE_SOFT_SAMPLES &&
        !latestPartialWords.length &&
        !pendingWords.length;
      const hardReady = sessionSamples >= SESSION_ROTATE_HARD_SAMPLES;
      if (softReady || hardReady) {
        rotateSession();
      }
      postMessage({ type: "ack" });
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
