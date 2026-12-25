import { useCallback, useEffect, useRef, useState } from "react";
import { db, normalize, rebuildMeetingSearch } from "./db";
import {
  createRecognizer,
  hasSpeechRecognition,
  hasTinyAsrSupport,
  isIosDevice,
  permissionSettingsHint,
  requestMicrophoneAccess,
  speechErrorMessage,
  startTinyAsrSession,
  terminateTinyAsrWorker,
  unlockAudioContext,
  type SpeechEngine,
  type TinyAsrSession,
} from "./speech";
import type { Language, Meeting, TranscriptSegment } from "./types";

type Theme = "system" | "light" | "dark";
type SegmentTranslationStatus = { message: string; retryable?: boolean };
type LocalTranslationModel = "hy-mt3" | "nllb";
const pageSize = 50;
const translationLockKey = "roza-persian-translation-lock";
const localModelStorageKey = (model: LocalTranslationModel) => `roza-persian-model-${model}-v1`;
const localModelMeta: Record<LocalTranslationModel, { label: string; sizeHint: string; note: string }> = {
  "hy-mt3": {
    label: "Tencent Hy-MT3 1.8B (Recommended)",
    sizeHint: "~1.1 GB",
    note: "High-quality Swedish/English ↔ Persian via WebGPU (falls back to WASM). Best on desktop, iPad, and modern Android.",
  },
  nllb: {
    label: "NLLB-200 600M (Lighter / Mobile)",
    sizeHint: "~400 MB",
    note: "Smaller WASM model for iPhone or low-memory devices.",
  },
};
const languageLabels: Record<Language, string> = {
  "sv-SE": "Svenska",
  "en-US": "English",
  "fa-IR": "فارسی",
};
function translationPairFor(lang: Language) {
  if (lang === "fa-IR") {
    return {
      sourceNllb: "pes_Arab" as const,
      targetNllb: "swe_Latn" as const,
      sourceName: "Persian" as const,
      targetName: "Swedish" as const,
      targetDir: "ltr" as const,
      targetLangAttr: "sv",
    };
  }
  return {
    sourceNllb: lang === "sv-SE" ? ("swe_Latn" as const) : ("eng_Latn" as const),
    targetNllb: "pes_Arab" as const,
    sourceName: lang === "sv-SE" ? ("Swedish" as const) : ("English" as const),
    targetName: "Persian" as const,
    targetDir: "rtl" as const,
    targetLangAttr: "fa",
  };
}
const dateTitle = () =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date());
const clock = (value: number) =>
  new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);

export default function App() {
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem("roza-theme") as Theme) || "system",
  );
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [search, setSearch] = useState("");
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [labels, setLabels] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [language] = useState<Language>("sv-SE");
  const [interim, setInterim] = useState("");
  const [message, setMessage] = useState("");
  const [speechLog, setSpeechLog] = useState<string[]>([]);
  const [translationLog, setTranslationLog] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [translationState, setTranslationState] = useState<"off" | "loading" | "ready">("off");
  const [translationProgress, setTranslationProgress] = useState(0);
  const [localModel, setLocalModel] = useState<LocalTranslationModel>(() => (localStorage.getItem("roza-local-model") as LocalTranslationModel) || "hy-mt3");
  const [persianModelSaved, setPersianModelSaved] = useState(() => {
    const selected = (localStorage.getItem("roza-local-model") as LocalTranslationModel) || "hy-mt3";
    return localStorage.getItem(localModelStorageKey(selected)) === "1";
  });
  const [speechEngine, setSpeechEngine] = useState<SpeechEngine>(() => (localStorage.getItem("roza-speech-engine") as SpeechEngine) || "tinyasr");
  const [speechStatus, setSpeechStatus] = useState("");
  const [startingSpeech, setStartingSpeech] = useState(false);
  const [transcriptOrder, setTranscriptOrder] = useState<"newest" | "oldest">(() => (localStorage.getItem("roza-transcript-order") as "newest" | "oldest") || "newest");
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null);
  const [segmentTranslationStatus, setSegmentTranslationStatus] = useState<Record<string, SegmentTranslationStatus>>({});
  const [showDiagnostics, setShowDiagnostics] = useState(() => localStorage.getItem("roza-show-diagnostics") === "true");
  const recognizer = useRef<ReturnType<typeof createRecognizer>>(null);
  const tinyAsr = useRef<TinyAsrSession | null>(null);
  const activeRef = useRef<string | null>(null);
  const stopped = useRef(false);
  const recognitionStarting = useRef(false);
  const translationWorker = useRef<Worker | null>(null);
  const tabId = useRef(crypto.randomUUID());
  const meetingSaveInFlight = useRef<Promise<void>>(Promise.resolve());
  const pausingRecordings = useRef<Promise<void> | null>(null);
  const pauseOpenRecordingsRef = useRef<(reason: string) => Promise<void>>(async () => undefined);
  const idleAsrTimer = useRef<number | null>(null);
  const restartAttempts = useRef(0);
  const maxRestartAttempts = 8;

  const diagnosticsEnabledRef = useRef(showDiagnostics);
  useEffect(() => {
    diagnosticsEnabledRef.current = showDiagnostics;
  }, [showDiagnostics]);
  const traceSpeech = useCallback((event: string) => {
    if (!diagnosticsEnabledRef.current) return;
    const entry = `${new Date().toLocaleTimeString()} — ${event}`;
    console.info("[Roza speech]", entry);
    setSpeechLog((items) => [entry, ...items].slice(0, 16));
  }, []);
  const traceTranslation = useCallback((event: string) => {
    if (!diagnosticsEnabledRef.current) return;
    const entry = `${new Date().toLocaleTimeString()} — ${event}`;
    console.info("[Roza translation]", entry);
    setTranslationLog((items) => [entry, ...items].slice(0, 16));
  }, []);

  const loadMeetings = useCallback(async () => {
    const term = normalize(search);
    if (!term && labelFilter) {
      const filtered = await db.meetings.where("labels").equals(labelFilter).filter((meeting) => !meeting.deletedAt).toArray();
      return setMeetings(filtered.sort((a, b) => b.createdAt - a.createdAt).slice(0, page * pageSize));
    }
    if (!term)
      return setMeetings(
        await db.meetings
          .orderBy("createdAt")
          .reverse()
          .filter((m) => !m.deletedAt)
          .limit(page * pageSize)
          .toArray(),
      );
    const hits = await db.searchEntries
      .filter((entry) => entry.normalizedText.includes(term))
      .toArray();
    const found = (
      await db.meetings.bulkGet([...new Set(hits.map((hit) => hit.meetingId))])
    ).filter((m): m is Meeting => Boolean(m && !m.deletedAt && (!labelFilter || m.labels.includes(labelFilter))));
    setMeetings(found.sort((a, b) => b.createdAt - a.createdAt));
  }, [labelFilter, page, search]);
  const loadSegments = useCallback(async (id: string | null) => {
    if (!id) return setSegments([]);
    const rows = await db.segments
      .where("meetingId")
      .equals(id)
      .filter((segment) => !segment.deletedAt)
      .toArray();
    setSegments(
      rows.sort((a, b) => a.createdAt - b.createdAt || a.sequence - b.sequence),
    );
  }, []);
  const pauseOpenRecordings = useCallback(async (reason: string) => {
    if (pausingRecordings.current) return pausingRecordings.current;
    const task = (async () => {
      stopped.current = true;
      recognitionStarting.current = false;
      recognizer.current?.stop();
      recognizer.current = null;
      if (tinyAsr.current) {
        const session = tinyAsr.current;
        tinyAsr.current = null;
        await session.stop().catch(() => undefined);
      }
      setStartingSpeech(false);
      setSpeechStatus("");
      setInterim("");
      const recordings = await db.meetings.where("status").equals("recording").filter((meeting) => !meeting.deletedAt).toArray();
      if (!recordings.length) return;
      const updatedAt = Date.now();
      await db.transaction("rw", db.meetings, async () => {
        for (const meeting of recordings) {
          await db.meetings.put({ ...meeting, status: "paused", updatedAt });
        }
      });
      traceSpeech(`Recording paused: ${reason}`);
      await loadMeetings();
      await loadSegments(activeRef.current);
    })();
    pausingRecordings.current = task.catch(() => undefined);
    try {
      await task;
    } catch {
      setToast("Could not pause the active recording. Your changes remain saved on this device.");
    } finally {
      pausingRecordings.current = null;
    }
  }, [loadMeetings, loadSegments, traceSpeech]);
  useEffect(() => {
    pauseOpenRecordingsRef.current = pauseOpenRecordings;
  }, [pauseOpenRecordings]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("roza-theme", theme);
  }, [theme]);
  useEffect(() => () => {
    if (idleAsrTimer.current !== null) window.clearTimeout(idleAsrTimer.current);
    void tinyAsr.current?.stop().catch(() => undefined);
    tinyAsr.current = null;
    terminateTinyAsrWorker();
    translationWorker.current?.terminate();
    const lock = localStorage.getItem(translationLockKey);
    if (lock && JSON.parse(lock).tabId === tabId.current) localStorage.removeItem(translationLockKey);
  }, []);
  useEffect(() => {
    if (!toast || toast.startsWith("Syncing")) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    void pauseOpenRecordingsRef.current("Roza was reopened");
    const pauseForPageExit = () => void pauseOpenRecordingsRef.current("Roza was closed or reloaded");
    addEventListener("pagehide", pauseForPageExit);
    return () => {
      removeEventListener("pagehide", pauseForPageExit);
    };
  }, []);
  useEffect(() => {
    void loadMeetings();
  }, [loadMeetings]);
  useEffect(() => {
    void db.meetings.filter((meeting) => !meeting.deletedAt).toArray().then((items) => setLabels([...new Set(items.flatMap((meeting) => meeting.labels))].sort((a, b) => a.localeCompare(b))));
  }, [meetings]);
  useEffect(() => {
    activeRef.current = activeId;
    void loadSegments(activeId);
  }, [activeId, loadSegments]);

  const active = meetings.find((m) => m.id === activeId) || null;
  async function saveTranslation(id: string, translatedText: string) {
    const segment = await db.segments.get(id);
    if (!segment) return;
    await db.segments.put({ ...segment, translatedText, updatedAt: Date.now() });
    setSegmentTranslationStatus((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    await loadSegments(segment.meetingId);
  }
  function requestTranslation(segment: TranscriptSegment, source: Language) {
    if (translationState === "ready") {
      const pair = translationPairFor(source);
      traceTranslation(`Translating row ${segment.sequence} (${pair.sourceName} → ${pair.targetName})`);
      setSegmentTranslationStatus((current) => ({ ...current, [segment.id]: { message: `Translating to ${pair.targetName} offline…` } }));
      translationWorker.current?.postMessage({ type: "translate", id: segment.id, text: segment.text, source: pair.sourceNllb, target: pair.targetNllb, model: localModel });
    }
  }
  function claimTranslationLock() {
    const raw = localStorage.getItem(translationLockKey);
    const current = raw ? JSON.parse(raw) as { tabId: string; expiresAt: number } : null;
    if (current && current.tabId !== tabId.current && current.expiresAt > Date.now()) return false;
    localStorage.setItem(translationLockKey, JSON.stringify({ tabId: tabId.current, expiresAt: Date.now() + 30 * 60 * 1000 }));
    return JSON.parse(localStorage.getItem(translationLockKey) || "{}").tabId === tabId.current;
  }
  function releaseTranslationLock() {
    const raw = localStorage.getItem(translationLockKey);
    if (raw && JSON.parse(raw).tabId === tabId.current) localStorage.removeItem(translationLockKey);
  }
  function selectSpeechEngine(engine: SpeechEngine) {
    if (engine === "browser") {
      void tinyAsr.current?.stop().catch(() => undefined);
      tinyAsr.current = null;
      terminateTinyAsrWorker();
    }
    setSpeechEngine(engine);
    localStorage.setItem("roza-speech-engine", engine);
  }
  function disableTranslation() {
    translationWorker.current?.terminate();
    translationWorker.current = null;
    setTranslationState("off");
    setTranslationProgress(0);
    releaseTranslationLock();
    setToast("Translation model unloaded from memory");
  }
  function selectLocalModel(model: LocalTranslationModel) {
    if (model === localModel) return;
    translationWorker.current?.terminate();
    translationWorker.current = null;
    setTranslationState("off");
    setTranslationProgress(0);
    releaseTranslationLock();
    setLocalModel(model);
    localStorage.setItem("roza-local-model", model);
    setPersianModelSaved(localStorage.getItem(localModelStorageKey(model)) === "1");
  }
  async function enableTranslation() {
    if (translationState !== "off") return;
    const selectedModel = localModel;
    const meta = localModelMeta[selectedModel];
    if (!persianModelSaved && !window.confirm(`Download ${meta.label} (${meta.sizeHint})? This one-time download is cached on your device, so Wi-Fi is recommended.`)) return;
    if (!claimTranslationLock()) {
      setToast("Persian translation is active in another Roza tab. Close that tab first.");
      return;
    }
    const worker = new Worker(new URL("./translation.worker.ts", import.meta.url), { type: "module" });
    translationWorker.current = worker;
    setTranslationState("loading");
    worker.onmessage = (event: MessageEvent<{ type: string; id?: string; text?: string; progress?: number; message?: string }>) => {
      if (event.data.type === "progress") setTranslationProgress(Math.round(event.data.progress ?? 0));
      if (event.data.type === "translated" && event.data.id) void saveTranslation(event.data.id, event.data.text ?? "");
      if (event.data.type === "error") {
        setTranslationState("off");
        releaseTranslationLock();
        localStorage.removeItem(localModelStorageKey(selectedModel));
        setPersianModelSaved(false);
        setToast(event.data.message ?? "Translation failed.");
      }
      if (event.data.type === "ready") {
        setTranslationState("ready");
        localStorage.setItem(localModelStorageKey(selectedModel), "1");
        setPersianModelSaved(true);
        setToast("Persian translation is ready");
        if (activeRef.current) {
          void Promise.all([
            db.meetings.get(activeRef.current),
            db.segments.where("meetingId").equals(activeRef.current).toArray(),
          ]).then(([meeting, rows]) => {
            const pair = translationPairFor(meeting?.language ?? "sv-SE");
            rows
              .filter((row) => !row.translatedText && !row.deletedAt)
              .forEach((row) => worker.postMessage({ type: "translate", id: row.id, text: row.text, source: pair.sourceNllb, target: pair.targetNllb, model: selectedModel }));
          });
        }
      }
    };
    worker.postMessage({ type: "load", model: selectedModel });
  }
  async function createMeeting() {
    const now = Date.now();
    const meeting: Meeting = {
      id: crypto.randomUUID(),
      title: dateTitle(),
      createdAt: now,
      updatedAt: now,
      language,
      status: "paused",
      labels: [],
      lastPersistedSequence: 0,
    };
    await db.transaction(
      "rw",
      db.meetings,
      db.searchEntries,
      async () => {
        await db.meetings.add(meeting);
        await rebuildMeetingSearch(meeting);
      },
    );
    setSearch("");
    setPage(1);
    setActiveId(meeting.id);
    setSidebarOpen(false);
    await loadMeetings();
  }
  async function saveMeeting(changes: Partial<Meeting>) {
    const meetingId = activeRef.current;
    if (!meetingId) return;
    const task = meetingSaveInFlight.current.then(async () => {
      const current = await db.meetings.get(meetingId);
      if (!current || current.deletedAt) return;
      const next = { ...current, ...changes, updatedAt: Date.now() };
      setMeetings((items) => items.map((meeting) => (meeting.id === next.id ? next : meeting)).sort((a, b) => b.createdAt - a.createdAt));
      await db.transaction("rw", db.meetings, db.searchEntries, async () => {
        await db.meetings.put(next);
        await rebuildMeetingSearch(next);
      });
      await loadMeetings();
    });
    meetingSaveInFlight.current = task.catch(() => undefined);
    await task;
  }
  async function saveFinal(text: string) {
    const meetingId = activeRef.current;
    if (!meetingId || !text) return;
    traceSpeech(`Final text received (${text.length} characters)`);
    let saved: TranscriptSegment | undefined;
    let source: Language = "sv-SE";
    await db.transaction(
      "rw",
      db.meetings,
      db.segments,
      db.searchEntries,
      async () => {
        const meeting = await db.meetings.get(meetingId);
        if (!meeting) return;
        source = meeting.language;
        const now = Date.now();
        const segment: TranscriptSegment = {
          id: crypto.randomUUID(),
          meetingId,
          sequence: meeting.lastPersistedSequence + 1,
          text,
          recognizedText: text,
          createdAt: now,
          updatedAt: now,
        };
        const updated = {
          ...meeting,
          lastPersistedSequence: segment.sequence,
          updatedAt: now,
        };
        await db.meetings.put(updated);
        await db.segments.add(segment);
        saved = segment;
        await db.searchEntries.put({
          id: `segment:${segment.id}`,
          meetingId,
          segmentId: segment.id,
          source: "transcript",
          normalizedText: normalize(text),
          preview: text,
        });
      },
    );
    setInterim("");
    await loadSegments(meetingId);
    await loadMeetings();
    if (saved) {
      requestTranslation(saved, source);
    }
  }
  function beginRecognition(language: Language) {
    if (stopped.current || recognitionStarting.current) return;
    recognitionStarting.current = true;
    traceSpeech("Creating recognizer");
    const next = createRecognizer(
      language,
      (text) => {
        if (text) {
          traceSpeech(`Interim text received (${text.length} characters)`);
          restartAttempts.current = 0;
        }
        setInterim(text);
      },
      (text) => {
        restartAttempts.current = 0;
        void saveFinal(text);
      },
      () => {
        recognitionStarting.current = false;
        traceSpeech("Recognizer ended");
        if (stopped.current) return;
        if (restartAttempts.current >= maxRestartAttempts) {
          traceSpeech(`Giving up after ${restartAttempts.current} restart attempts`);
          stopped.current = true;
          setMessage("Live transcription kept stopping unexpectedly. Press Start to try again.");
          void saveMeeting({ status: "paused" });
          return;
        }
        const delay = Math.min(400 * 2 ** restartAttempts.current, 8000);
        restartAttempts.current += 1;
        window.setTimeout(() => beginRecognition(language), delay);
      },
      (error) => {
        traceSpeech(`Recognizer error: ${error}`);
        setMessage(speechErrorMessage(error));
        if (["not-allowed", "service-not-allowed", "audio-capture", "network"].includes(error)) {
          stopped.current = true;
          void saveMeeting({ status: "paused" });
        }
      },
      traceSpeech,
    );
    if (!next) {
      recognitionStarting.current = false;
      return;
    }
    recognizer.current = next;
    try {
      next.start();
      traceSpeech("Recognizer start requested");
      setMessage("");
    } catch (error) {
      recognitionStarting.current = false;
      traceSpeech(`Recognizer start threw: ${error instanceof Error ? error.name : "unknown error"}`);
      setMessage("Could not start transcription. Try Start once more.");
    }
  }
  async function start() {
    traceSpeech(`Start pressed (${speechEngine})`);
    if (!active || startingSpeech) {
      traceSpeech("Stopped: no active session or already starting");
      return;
    }

    if (speechEngine === "tinyasr") {
      if (idleAsrTimer.current !== null) {
        window.clearTimeout(idleAsrTimer.current);
        idleAsrTimer.current = null;
      }
      if (!hasTinyAsrSupport()) {
        traceSpeech("Stopped: TinyASR browser requirements unavailable");
        return setMessage("Offline TinyASR is unavailable in this browser. Switch to Browser speech in Settings or update your browser.");
      }

      // Unlock AudioContext synchronously inside the user tap so iOS/iPadOS Safari allows audio capture.
      const unlockedCtx = unlockAudioContext();
      stopped.current = false;
      setStartingSpeech(true);
      setMessage("");
      setSpeechStatus("Starting offline speech engine…");

      try {
        const session = await startTinyAsrSession({
          language: active.language,
          audioContext: unlockedCtx,
          onStatus: (statusText) => setSpeechStatus(statusText),
          onInterim: (text) => setInterim(text),
          onFinal: (text) => void saveFinal(text),
          onInterrupted: (reason) => {
            traceSpeech(`TinyASR interrupted: ${reason}`);
            setMessage(reason);
            void stop("paused");
          },
          onError: (err) => {
            traceSpeech(`TinyASR error: ${err}`);
            setMessage(err);
            void stop("paused");
          },
          onEvent: traceSpeech,
        });

        if (stopped.current) {
          await session.stop();
          return;
        }

        tinyAsr.current = session;
        await saveMeeting({ status: "recording", startedAt: active.startedAt || Date.now() });
        traceSpeech("Session marked as recording (TinyASR)");
      } catch (error) {
        if (unlockedCtx && unlockedCtx.state !== "closed") {
          void unlockedCtx.close().catch(() => undefined);
        }
        const errName = error instanceof Error ? error.name : "";
        const errText = error instanceof Error ? error.message : "Could not start offline transcription.";
        traceSpeech(`TinyASR start failed: ${errName || errText}`);
        if (errName === "NotAllowedError" || errName === "PermissionDeniedError") {
          setMessage(permissionSettingsHint());
        } else if (errName === "NotFoundError") {
          setMessage("No microphone is available. Disconnect Bluetooth audio and try again.");
        } else {
          setMessage(errText);
        }
      } finally {
        setStartingSpeech(false);
        setSpeechStatus("");
      }
      return;
    }

    if (!hasSpeechRecognition()) {
      traceSpeech("Stopped: speech recognition API unavailable");
      return setMessage(
        /CriOS/.test(navigator.userAgent)
          ? "Chrome on iPhone/iPad does not provide reliable live transcription. Switch to TinyASR in Settings or open Roza in Safari."
          : "Live transcription is unavailable in this browser. Switch to TinyASR in Settings.",
      );
    }
    try {
      traceSpeech("Requesting microphone permission");
      await requestMicrophoneAccess();
      traceSpeech("Microphone permission granted");
    } catch (error) {
      traceSpeech(`Microphone permission failed: ${error instanceof Error ? error.name : "unknown error"}`);
      return setMessage(permissionSettingsHint());
    }
    stopped.current = false;
    restartAttempts.current = 0;
    await saveMeeting({ status: "recording", startedAt: active.startedAt || Date.now() });
    traceSpeech("Session marked as recording");
    beginRecognition(active.language);
  }
  async function stop(status: "paused" | "complete") {
    stopped.current = true;
    recognitionStarting.current = false;
    recognizer.current?.stop();
    recognizer.current = null;
    if (tinyAsr.current) {
      const session = tinyAsr.current;
      tinyAsr.current = null;
      await session.stop().catch(() => undefined);
    }
    if (status === "complete") {
      if (idleAsrTimer.current !== null) {
        window.clearTimeout(idleAsrTimer.current);
        idleAsrTimer.current = null;
      }
      terminateTinyAsrWorker();
    } else if (speechEngine === "tinyasr") {
      // If paused for 20s, release the WASM worker RAM back to the OS (reloads fast from local cache).
      if (idleAsrTimer.current !== null) window.clearTimeout(idleAsrTimer.current);
      idleAsrTimer.current = window.setTimeout(() => {
        if (!tinyAsr.current) {
          terminateTinyAsrWorker();
          traceSpeech("TinyASR worker unloaded after idle pause to free RAM");
        }
        idleAsrTimer.current = null;
      }, 20_000);
    }
    setStartingSpeech(false);
    setSpeechStatus("");
    setInterim("");
    await saveMeeting({
      status,
      endedAt: status === "complete" ? Date.now() : undefined,
    });
  }
  async function edit(segment: TranscriptSegment, text: string) {
    const next = {
      ...segment,
      text,
      editedAt: Date.now(),
      updatedAt: Date.now(),
    };
    await db.transaction(
      "rw",
      db.segments,
      db.searchEntries,
      async () => {
        await db.segments.put(next);
        await db.searchEntries.put({
          id: `segment:${segment.id}`,
          meetingId: segment.meetingId,
          segmentId: segment.id,
          source: "transcript",
          normalizedText: normalize(text),
          preview: text,
        });
      },
    );
    await loadSegments(segment.meetingId);
  }
  async function deleteMeeting() {
    if (!active || !window.confirm(`Delete “${active.title}”?`)) return;
    const now = Date.now();
    const meeting = { ...active, deletedAt: now, updatedAt: now };
    const meetingSegments = await db.segments
      .where("meetingId")
      .equals(active.id)
      .toArray();
    await db.transaction(
      "rw",
      db.meetings,
      db.segments,
      async () => {
        await db.meetings.put(meeting);
        for (const segment of meetingSegments) {
          await db.segments.put({ ...segment, deletedAt: now, updatedAt: now });
        }
      },
    );
    stopped.current = true;
    recognizer.current?.stop();
    recognizer.current = null;
    if (tinyAsr.current) {
      const session = tinyAsr.current;
      tinyAsr.current = null;
      await session.stop().catch(() => undefined);
    }
    terminateTinyAsrWorker();
    setStartingSpeech(false);
    setSpeechStatus("");
    setActiveId(null);
    await loadMeetings();
  }
  async function exportMeeting() {
    if (!active) return;
    const filename = `${active.title.trim().replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "roza-session"}.md`;
    const rows = segments.flatMap((segment) => [
      `### ${clock(segment.createdAt)}`,
      "",
      segment.text,
      ...(segment.translatedText ? ["", `> ${segment.translatedText}`] : []),
      "",
    ]);
    const content = [
      `# ${active.title}`,
      "",
      `- Date: ${new Date(active.createdAt).toLocaleString()}`,
      `- Language: ${translationPairFor(active.language).sourceName}`,
      ...(active.labels.length ? [`- Labels: ${active.labels.join(", ")}`] : []),
      "",
      "## Transcript",
      "",
      ...rows,
    ].join("\n");
    const file = new File([content], filename, { type: "text/markdown;charset=utf-8" });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ title: active.title, files: [file] });
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    setToast("Transcript exported");
  }
  function translatePendingOffline() {
    if (!active) return setToast("Open a session first.");
    if (translationState !== "ready") return setToast("Activate the offline translation model first.");
    const pending = segments.filter((segment) => !segment.deletedAt && segment.text.trim() && !segment.translatedText);
    if (!pending.length) return setToast("All rows are already translated.");
    pending.forEach((segment) => requestTranslation(segment, active.language));
    setToast(`Translating ${pending.length} row(s) offline…`);
  }
  async function resetAppCache() {
    if (!window.confirm("Reset Roza's app cache and reload? Your saved sessions will stay on this device.")) return;
    setToast("Resetting app cache…");
    const registrations = await navigator.serviceWorker?.getRegistrations();
    await Promise.all(registrations?.map((registration) => registration.unregister()) ?? []);
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
    localStorage.removeItem("roza-persian-model");
    localStorage.removeItem(localModelStorageKey("hy-mt3"));
    localStorage.removeItem(localModelStorageKey("nllb"));
    localStorage.removeItem(translationLockKey);
    window.location.reload();
  }
  const displayedSegments = transcriptOrder === "newest" ? [...segments].reverse() : segments;
  function toggleTranscriptOrder() {
    const next = transcriptOrder === "newest" ? "oldest" : "newest";
    setTranscriptOrder(next);
    localStorage.setItem("roza-transcript-order", next);
  }
  const statusLabel: Record<Meeting["status"], string> = {
    recording: "Recording",
    paused: "Paused",
    interrupted: "Interrupted",
    complete: "Complete",
  };
  return (
    <main className="app-shell">
      {sidebarOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="brand-row">
          <div>
            <p className="eyebrow">Study companion</p>
            <h1>Roza</h1>
          </div>
          <div className="brand-actions">
            <button onClick={() => void createMeeting()}>+ New</button>
            <button
              type="button"
              className="icon-btn sidebar-close"
              aria-label="Close sessions"
              onClick={() => setSidebarOpen(false)}
            >
              ✕
            </button>
          </div>
        </div>
        <input
          className="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder="Search lessons"
        />
        <section className="label-section">
          <p className="eyebrow">Labels</p>
          <div className="label-list">
            <button className={!labelFilter ? "label-active" : ""} onClick={() => { setLabelFilter(null); setPage(1); }}>All sessions</button>
            {labels.map((label) => <button key={label} className={labelFilter === label ? "label-active" : ""} onClick={() => { setLabelFilter(label); setPage(1); }}>{label}</button>)}
          </div>
        </section>
        <nav className="meeting-list" onScroll={(event) => {
          const list = event.currentTarget;
          if (!search && meetings.length >= page * pageSize && list.scrollTop + list.clientHeight >= list.scrollHeight - 24) setPage((value) => value + 1);
        }}>
          {meetings.map((m) => (
            <button
              key={m.id}
              className={`meeting-item ${m.id === activeId ? "selected" : ""}`}
              onClick={() => {
                setActiveId(m.id);
                setSidebarOpen(false);
              }}
            >
              <strong>{m.title}</strong>
              <span>
                {clock(m.createdAt)} ·{" "}
                {languageLabels[m.language] ?? m.language}
              </span>
              {m.labels.length > 0 && <small>{m.labels.join(" · ")}</small>}
            </button>
          ))}
        </nav>
        <details className="settings-panel">
          <summary>Settings</summary>
          <section className="translation-engine-setting">
            <label>
              Transcription engine
              <select value={speechEngine} disabled={active?.status === "recording" || startingSpeech} onChange={(event) => selectSpeechEngine(event.target.value as SpeechEngine)}>
                <option value="tinyasr">TinyASR (Offline / All devices)</option>
                <option value="browser">Browser speech (Web Speech API)</option>
              </select>
            </label>
            <small>
              {speechEngine === "tinyasr"
                ? "Runs locally on iOS, iPadOS, Android, and desktop. Downloads a ~35 MB language model once and caches it."
                : "Uses the browser's built-in online speech service. Not supported in Chrome on iOS/iPadOS or Firefox."}
            </small>
            {speechEngine === "tinyasr" && translationState !== "off" && isIosDevice() && (
              <small>Tip: On iPhone, NLLB-200 uses less memory alongside TinyASR than Hy-MT3 1.8B.</small>
            )}
          </section>
          <section className={`translation-panel ${persianModelSaved ? "translation-ready" : ""}`}>
            <div>
              <p className="eyebrow">Offline translation</p>
              <strong>Persian ↔ Swedish</strong>
            </div>
            <button type="button" onClick={() => void enableTranslation()} disabled={translationState !== "off"}>
              {translationState === "loading" ? `Downloading ${translationProgress}%` : translationState === "ready" ? "✓ Model active" : persianModelSaved ? "Activate model" : `Download (${localModelMeta[localModel].sizeHint})`}
            </button>
            {translationState !== "off" && (
              <button type="button" className="quiet" style={{ gridColumn: "1 / -1", width: "100%" }} onClick={disableTranslation}>
                Unload model (free RAM)
              </button>
            )}
            <select
              aria-label="Local translation model"
              style={{ gridColumn: "1 / -1", fontSize: ".78rem" }}
              value={localModel}
              disabled={translationState === "loading"}
              onChange={(event) => selectLocalModel(event.target.value as LocalTranslationModel)}
            >
              <option value="hy-mt3">{localModelMeta["hy-mt3"].label}</option>
              <option value="nllb">{localModelMeta.nllb.label}</option>
            </select>
            {translationState === "ready" && active && (
              <button type="button" className="quiet" style={{ gridColumn: "1 / -1", width: "100%" }} onClick={translatePendingOffline}>
                Translate untranslated rows
              </button>
            )}
            <small>{localModelMeta[localModel].note}</small>
          </section>
          <section className="diagnostics-setting">
            <label>
              <input type="checkbox" checked={showDiagnostics} onChange={(event) => {
                setShowDiagnostics(event.target.checked);
                localStorage.setItem("roza-show-diagnostics", String(event.target.checked));
              }} />
              Show diagnostics
            </label>
            <small>Show temporary transcription and translation logs while troubleshooting.</small>
          </section>
        </details>
        <div className="account-panel">
          <small>All sessions stay private on this device.</small>
          <button className="quiet cache-reset" onClick={() => void resetAppCache()}>Reset app cache</button>
        </div>
      </aside>
      <section className="content">
        <header className="topbar">
          <button
            type="button"
            className="icon-btn menu-toggle"
            aria-label="Open sessions"
            onClick={() => setSidebarOpen(true)}
          >
            ☰
          </button>
          <span className="topbar-title">{active ? active.title : "Roza"}</span>
          <div className="topbar-actions">
            <label className="theme-select">
              <span className="sr-only">Theme</span>
              <select
                value={theme}
                onChange={(e) => setTheme(e.target.value as Theme)}
              >
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </label>
          </div>
        </header>
        {active ? (
          <section className="meeting-view">
            <div className="title-row">
              <input
                className="title-input"
                value={active.title}
                onChange={(e) => void saveMeeting({ title: e.target.value })}
              />
              <span className={`status-badge status-${active.status}`}>
                {active.status === "recording" && <span className="status-dot" />}
                {statusLabel[active.status]}
              </span>
            </div>
            <div className="meeting-options">
              <select
                value={active.language}
                disabled={active.status === "recording" || startingSpeech}
                onChange={(e) =>
                  void saveMeeting({ language: e.target.value as Language })
                }
              >
                <option value="sv-SE">Svenska (→ فارسی)</option>
                <option value="en-US">English (→ فارسی)</option>
                <option value="fa-IR">فارسی (→ Svenska)</option>
              </select>
              <input
                value={active.labels.join(", ")}
                onChange={(e) =>
                  void saveMeeting({
                    labels: e.target.value
                      .split(",")
                      .map((x) => x.trim())
                      .filter(Boolean),
                  })
                }
                placeholder="Labels, separated by commas"
              />
            </div>
            {active.labels.length > 0 && <div className="applied-labels">{active.labels.map((label) => <span key={label}>{label}</span>)}</div>}
            <div className="caption-card">
              <p className="eyebrow">
                {active.status === "recording"
                  ? "Live subtitles"
                  : active.status}
              </p>
              <div
                className="caption"
                dir={active.language === "fa-IR" && !speechStatus && interim ? "rtl" : "ltr"}
                lang={active.language === "fa-IR" && !speechStatus && interim ? "fa" : undefined}
              >
                {speechStatus || interim || (active.status === "recording" ? "Listening…" : "Press Start to show live subtitles.")}
              </div>
            </div>
            {showDiagnostics && <>
              <details className="speech-debug">
                <summary>Transcription diagnostic</summary>
                <p>This log stays only in this browser until the page is refreshed.</p>
                {speechLog.length === 0 ? <p>No speech activity yet.</p> : <ol>{speechLog.map((entry, index) => <li key={`${entry}-${index}`}>{entry}</li>)}</ol>}
              </details>
              <details className="speech-debug">
                <summary>Translation diagnostic</summary>
                <p>This log stays only in this browser until the page is refreshed.</p>
                {translationLog.length === 0 ? <p>No translation activity yet.</p> : <ol>{translationLog.map((entry, index) => <li key={`${entry}-${index}`}>{entry}</li>)}</ol>}
              </details>
            </>}
            <div className="controls">
              <div className="controls-primary">
                {active.status === "recording" ? (
                  <button className="pause-btn" onClick={() => void stop("paused")}>
                    <span className="btn-icon">⏸</span> Pause
                  </button>
                ) : (
                  <button className="record-btn" onClick={() => void start()} disabled={startingSpeech}>
                    <span className="btn-icon">●</span>
                    {startingSpeech ? "Loading…" : active.status === "complete" ? "Resume" : "Start"}
                  </button>
                )}
                <button className="quiet" onClick={() => void stop("complete")}>
                  Finish
                </button>
                <button className="quiet" onClick={() => void exportMeeting()}>
                  Export
                </button>
              </div>
              <button className="danger" onClick={() => void deleteMeeting()}>
                Delete session
              </button>
            </div>
            {message && <p className="message">{message}</p>}
            <div className="transcript">
              <div className="transcript-header">
                <h2>
                  Transcript
                  {segments.length > 0 && <span className="transcript-count">{segments.length}</span>}
                </h2>
                {segments.length > 1 && (
                  <button
                    type="button"
                    className="quiet sort-toggle"
                    onClick={toggleTranscriptOrder}
                  >
                    {transcriptOrder === "newest" ? "↓ Newest first" : "↑ Oldest first"}
                  </button>
                )}
              </div>
              {displayedSegments.length ? (
                displayedSegments.map((s) => (
                  <article key={s.id} className="transcript-row">
                    <span className="segment-num">#{s.sequence}</span>
                    <time>{clock(s.createdAt)}</time>
                    <div className="segment-body">
                      {editingSegmentId === s.id ? (
                        <textarea
                          autoFocus
                          dir={active.language === "fa-IR" ? "rtl" : "ltr"}
                          lang={active.language === "fa-IR" ? "fa" : undefined}
                          rows={Math.max(2, Math.ceil(s.text.length / 55))}
                          value={s.text}
                          onChange={(e) => void edit(s, e.target.value)}
                          onBlur={() => setEditingSegmentId(null)}
                        />
                      ) : (
                        <p
                          className="segment-text"
                          dir={active.language === "fa-IR" ? "rtl" : "ltr"}
                          lang={active.language === "fa-IR" ? "fa" : undefined}
                          title="Tap to edit"
                          onClick={() => setEditingSegmentId(s.id)}
                        >
                          {s.text}
                        </p>
                      )}
                      {s.translatedText && (
                        <p
                          className="translated-text"
                          dir={translationPairFor(active.language).targetDir}
                          lang={translationPairFor(active.language).targetLangAttr}
                        >
                          {s.translatedText}
                        </p>
                      )}
                      {!s.translatedText && segmentTranslationStatus[s.id] && (
                        <div className="translation-status">
                          <span>{segmentTranslationStatus[s.id].message}</span>
                        </div>
                      )}
                    </div>
                  </article>
                ))
              ) : (
                <p className="empty">
                  Final subtitles save here automatically.
                </p>
              )}
            </div>
          </section>
        ) : (
          <section className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">🎙️</div>
            <p className="eyebrow">Swedish, English, and Persian live subtitles</p>
            <h2>Start a lesson when you are ready.</h2>
            <p className="empty-state-hint">
              Everything stays 100% private and offline on this device.
            </p>
            <button onClick={() => void createMeeting()}>New session</button>
          </section>
        )}
      </section>
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
