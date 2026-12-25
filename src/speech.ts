import { startAudioCapture, unlockAudioContext, type AudioCaptureHandle } from "./audio-capture";
import type { Language } from "./types";

export type SpeechEngine = "tinyasr" | "browser";

export function isTauriRuntime() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

type ResultItem = { transcript: string };
type ResultList = { length: number; [index: number]: { isFinal: boolean; 0: ResultItem } };
type RecognitionEvent = { resultIndex: number; results: ResultList };
type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: RecognitionEvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onaudioend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
};
type RecognitionCtor = new () => Recognition;

export { unlockAudioContext };

export function hasSpeechRecognition() {
  const browser = window as typeof window & { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return Boolean(browser.SpeechRecognition || browser.webkitSpeechRecognition);
}

export function hasTinyAsrSupport() {
  if (isTauriRuntime()) {
    return Boolean(navigator.mediaDevices?.getUserMedia);
  }
  return (
    typeof WebAssembly !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof DecompressionStream !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

export function isIosDevice() {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export function permissionSettingsHint() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "Allow Microphone for this browser in iPad Settings, then try again.";
  if (/iPhone/.test(ua)) return "Allow Microphone for this browser in iPhone Settings, then try again.";
  if (/Android/.test(ua)) return "Allow Microphone for this browser in Android Settings, then try again.";
  return "Allow microphone access for this site in your browser settings, then try again.";
}

export async function requestMicrophoneAccess() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("microphone-unavailable");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  stream.getTracks().forEach((track) => track.stop());
}

export function speechErrorMessage(error: string) {
  if (error === "not-allowed" || error === "service-not-allowed") return `${permissionSettingsHint()} If it still fails in Chrome on iPhone/iPad, open Roza in Safari.`;
  if (error === "network") return "Live transcription needs an internet connection in this browser.";
  if (error === "audio-capture") return "No microphone is available. Disconnect Bluetooth audio and try again.";
  return `Transcription stopped: ${error}`;
}

export function createRecognizer(language: Language, onInterim: (text: string) => void, onFinal: (text: string) => void, onEnd: () => void, onError: (message: string) => void, onEvent?: (event: string) => void) {
  const browser = window as typeof window & { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  const Constructor = browser.SpeechRecognition || browser.webkitSpeechRecognition;
  if (!Constructor) return null;
  const recognition = new Constructor();
  recognition.lang = language;
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.onresult = (event) => {
    let interim = "";
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      const text = result[0].transcript.trim();
      if (result.isFinal) onFinal(text);
      else interim += `${text} `;
    }
    onInterim(interim.trim());
  };
  recognition.onend = onEnd;
  recognition.onerror = (event) => onError(event.error);
  recognition.onstart = () => onEvent?.("Recognition service started");
  recognition.onaudiostart = () => onEvent?.("Microphone audio reached recognition");
  recognition.onaudioend = () => onEvent?.("Microphone audio ended");
  recognition.onspeechstart = () => onEvent?.("Speech detected");
  recognition.onspeechend = () => onEvent?.("Speech ended");
  return recognition;
}

type TinyAsrWorkerMessage =
  | { type: "status"; message: string }
  | { type: "progress"; percent: number; message: string }
  | { type: "event"; event: string }
  | { type: "started"; language: Language }
  | { type: "interim"; text: string }
  | { type: "final"; text: string }
  | { type: "ack" }
  | { type: "stopped" }
  | { type: "error"; message: string };

let sharedWorker: Worker | null = null;

function getTinyAsrWorker(): Worker {
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL("./tinyasr.worker.ts", import.meta.url), { type: "module" });
  }
  return sharedWorker;
}

export function terminateTinyAsrWorker() {
  if (isTauriRuntime()) {
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("asr_unload")).catch(() => undefined);
    return;
  }
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
}

export type TinyAsrSession = {
  stop: () => Promise<void>;
};

type StartTinyAsrOptions = {
  language: Language;
  audioContext?: AudioContext | null;
  onStatus?: (message: string) => void;
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onInterrupted: (reason: string) => void;
  onError: (message: string) => void;
  onEvent?: (event: string) => void;
};

async function startNativeTauriAsrSession({
  language,
  audioContext,
  onStatus,
  onInterim,
  onFinal,
  onInterrupted,
  onError,
  onEvent,
}: StartTinyAsrOptions): Promise<TinyAsrSession> {
  const [{ invoke }, { listen }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
  ]);

  let stopped = false;
  let capture: AudioCaptureHandle | null = null;
  const unlisteners: Array<() => void> = [];

  try {
    unlisteners.push(
      await listen<string>("asr-status", (e) => {
        if (!stopped) onStatus?.(e.payload);
      }),
      await listen<string>("asr-interim", (e) => {
        if (!stopped) onInterim(e.payload);
      }),
      await listen<string>("asr-final", (e) => {
        onFinal(e.payload);
      }),
      await listen<string>("asr-event", (e) => {
        onEvent?.(e.payload);
      }),
      await listen<string>("asr-error", (e) => {
        if (!stopped) onError(e.payload);
      }),
    );

    await invoke("asr_start", { language });

    capture = await startAudioCapture({
      audioContext,
      onChunk: (pcm) => {
        if (!stopped) {
          // Transfer raw Float32Array bytes directly over Tauri v2 binary IPC (no JSON overhead).
          const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
          void invoke("asr_push_audio", bytes).catch(() => undefined);
        }
      },
      onInterrupted: (reason) => {
        if (!stopped) onInterrupted(reason);
      },
      onEvent,
    });
  } catch (error) {
    stopped = true;
    await invoke("asr_stop").catch(() => undefined);
    unlisteners.forEach((fn) => fn());
    throw error;
  }

  onStatus?.("");

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (capture) {
        await capture.stop();
        capture = null;
      }
      await invoke("asr_stop").catch(() => undefined);
      unlisteners.forEach((fn) => fn());
    },
  };
}

export async function startTinyAsrSession({
  language,
  audioContext,
  onStatus,
  onInterim,
  onFinal,
  onInterrupted,
  onError,
  onEvent,
}: StartTinyAsrOptions): Promise<TinyAsrSession> {
  if (isTauriRuntime()) {
    return startNativeTauriAsrSession({
      language,
      audioContext,
      onStatus,
      onInterim,
      onFinal,
      onInterrupted,
      onError,
      onEvent,
    });
  }
  const worker = getTinyAsrWorker();
  const wasmBaseUrl = new URL(`${import.meta.env.BASE_URL}tinyasr/`, window.location.origin).toString();
  let stopped = false;
  let capture: AudioCaptureHandle | null = null;
  let inFlightChunks = 0;

  const stopPromise = {
    resolve: null as (() => void) | null,
  };

  const handleWorkerMessage = (event: MessageEvent<TinyAsrWorkerMessage>) => {
    const msg = event.data;
    if (msg.type === "ack") {
      inFlightChunks = Math.max(0, inFlightChunks - 1);
    } else if (msg.type === "status") {
      onStatus?.(msg.message);
      onEvent?.(msg.message);
    } else if (msg.type === "progress") {
      onStatus?.(msg.message);
    } else if (msg.type === "event") {
      onEvent?.(msg.event);
    } else if (msg.type === "interim") {
      if (!stopped) onInterim(msg.text);
    } else if (msg.type === "final") {
      onFinal(msg.text);
    } else if (msg.type === "stopped") {
      stopPromise.resolve?.();
      stopPromise.resolve = null;
    } else if (msg.type === "error") {
      onEvent?.(`TinyASR error: ${msg.message}`);
      onError(msg.message);
    }
  };

  const handleWorkerError = (event: ErrorEvent) => {
    onError(event.message || "Offline speech worker crashed.");
  };

  // Wait for the WASM engine + language model to initialize before opening the microphone.
  await new Promise<void>((resolve, reject) => {
    const onBootMessage = (event: MessageEvent<TinyAsrWorkerMessage>) => {
      const msg = event.data;
      if (msg.type === "status") {
        onStatus?.(msg.message);
        onEvent?.(msg.message);
      } else if (msg.type === "progress") {
        onStatus?.(msg.message);
      } else if (msg.type === "event") {
        onEvent?.(msg.event);
      } else if (msg.type === "started") {
        cleanupBoot();
        resolve();
      } else if (msg.type === "error") {
        cleanupBoot();
        reject(new Error(msg.message));
      }
    };
    const onBootError = (event: ErrorEvent) => {
      cleanupBoot();
      reject(new Error(event.message || "Could not start offline speech engine."));
    };
    const cleanupBoot = () => {
      worker.removeEventListener("message", onBootMessage);
      worker.removeEventListener("error", onBootError);
    };
    worker.addEventListener("message", onBootMessage);
    worker.addEventListener("error", onBootError);
    worker.postMessage({ type: "start", language, wasmBaseUrl });
  });

  worker.addEventListener("message", handleWorkerMessage);
  worker.addEventListener("error", handleWorkerError);

  try {
    capture = await startAudioCapture({
      audioContext,
      onChunk: (pcm) => {
        if (!stopped && inFlightChunks < 12) {
          inFlightChunks += 1;
          worker.postMessage({ type: "audio", pcm }, [pcm.buffer]);
        }
      },
      onInterrupted: (reason) => {
        if (!stopped) {
          onInterrupted(reason);
        }
      },
      onEvent,
    });
  } catch (error) {
    stopped = true;
    worker.postMessage({ type: "stop" });
    worker.removeEventListener("message", handleWorkerMessage);
    worker.removeEventListener("error", handleWorkerError);
    throw error;
  }

  onStatus?.("");

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (capture) {
        await capture.stop();
        capture = null;
      }
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          stopPromise.resolve = null;
          resolve();
        }, 3000);
        stopPromise.resolve = () => {
          window.clearTimeout(timer);
          resolve();
        };
        worker.postMessage({ type: "stop" });
      });
      worker.removeEventListener("message", handleWorkerMessage);
      worker.removeEventListener("error", handleWorkerError);
    },
  };
}
