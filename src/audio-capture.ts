type WakeLockSentinelLike = {
  released: boolean;
  release: () => Promise<void>;
};

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: {
    request: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
};

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  const win = window as typeof window & { webkitAudioContext?: AudioContextCtor };
  return win.AudioContext || win.webkitAudioContext || null;
}

/**
 * Create and resume an AudioContext synchronously inside a user tap/click handler.
 * iOS and iPadOS Safari keep AudioContexts suspended if created only after async awaits.
 */
export function unlockAudioContext(): AudioContext | null {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  const ctx = new Ctor();
  if (ctx.state === "suspended") {
    void ctx.resume().catch(() => undefined);
  }
  return ctx;
}

export type AudioCaptureHandle = {
  stop: () => Promise<void>;
};

type StartAudioCaptureOptions = {
  audioContext?: AudioContext | null;
  onChunk: (pcm16k: Float32Array) => void;
  onInterrupted: (reason: string) => void;
  onEvent?: (event: string) => void;
};

export async function startAudioCapture({
  audioContext,
  onChunk,
  onInterrupted,
  onEvent,
}: StartAudioCaptureOptions): Promise<AudioCaptureHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("microphone-unavailable");
  }

  const Ctor = getAudioContextCtor();
  if (!Ctor) {
    throw new Error("audio-context-unavailable");
  }

  const ctx = audioContext && audioContext.state !== "closed" ? audioContext : new Ctor();
  let stopped = false;
  let stream: MediaStream | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let silentGain: GainNode | null = null;
  let wakeLock: WakeLockSentinelLike | null = null;
  let rawMode = true;
  let heardSamples = 0;
  let peakLevel = 0;
  let warnedSilence = false;

  const acquireWakeLock = async () => {
    const nav = navigator as NavigatorWithWakeLock;
    if (stopped || !nav.wakeLock || document.visibilityState !== "visible") return;
    try {
      wakeLock = await nav.wakeLock.request("screen");
    } catch {
      // Wake lock is best-effort (may be unavailable in low-power mode).
    }
  };

  const onVisibilityChange = () => {
    if (!stopped && document.visibilityState === "visible") {
      void acquireWakeLock();
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => undefined);
      }
    }
  };

  const onContextStateChange = () => {
    if (stopped) return;
    const state = ctx.state as string;
    onEvent?.(`AudioContext state: ${state}`);
    if (state === "interrupted") {
      onInterrupted("Microphone audio was interrupted by the system (screen lock, call, or audio route change).");
    }
  };

  const detachStream = () => {
    if (source) {
      try { source.disconnect(); } catch { /* ignore */ }
      source = null;
    }
    if (stream) {
      stream.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
      stream = null;
    }
  };

  const attachStream = async (raw: boolean) => {
    const constraints: MediaStreamConstraints = {
      audio: raw
        ? {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          }
        : true,
    };

    const nextStream = await navigator.mediaDevices.getUserMedia(constraints);
    if (stopped) {
      nextStream.getTracks().forEach((t) => t.stop());
      return;
    }

    stream = nextStream;
    const track = stream.getAudioTracks()[0];
    if (track) {
      onEvent?.(`Microphone active (${raw ? "raw" : "browser-processed"}, ${ctx.sampleRate} Hz)`);
      track.onended = () => {
        if (!stopped) {
          onInterrupted("Microphone disconnected. Press Start to resume.");
        }
      };
    }

    source = ctx.createMediaStreamSource(stream);
    if (workletNode) {
      source.connect(workletNode);
    }
  };

  try {
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const workletUrl = `${import.meta.env.BASE_URL}pcm-worklet.js`;
    await ctx.audioWorklet.addModule(workletUrl);

    if (stopped) {
      await ctx.close().catch(() => undefined);
      return { stop: async () => undefined };
    }

    workletNode = new AudioWorkletNode(ctx, "roza-pcm-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
    });

    // Connecting through a zero-gain node keeps WebKit/Safari processing audio reliably
    // without echoing the microphone back to speakers.
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    workletNode.connect(silentGain);
    silentGain.connect(ctx.destination);

    workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (stopped) return;
      const chunk = event.data;
      for (let i = 0; i < chunk.length; i += 1) {
        const abs = Math.abs(chunk[i]);
        if (abs > peakLevel) peakLevel = abs;
      }
      heardSamples += chunk.length;

      // If raw capture yields 2 seconds of near-silence, retry once with browser audio processing.
      if (heardSamples >= 32000 && peakLevel < 0.001) {
        if (rawMode) {
          rawMode = false;
          heardSamples = 0;
          peakLevel = 0;
          onEvent?.("Raw microphone silent; switching to browser-processed audio");
          detachStream();
          void attachStream(false).catch((err) => {
            if (!stopped) {
              onInterrupted(err instanceof Error ? err.message : "Microphone could not be reopened.");
            }
          });
        } else if (!warnedSilence) {
          warnedSilence = true;
          onEvent?.("Warning: microphone input appears silent");
        }
      }

      onChunk(chunk);
    };

    ctx.addEventListener("statechange", onContextStateChange);
    document.addEventListener("visibilitychange", onVisibilityChange);

    await attachStream(true);
    await acquireWakeLock();
  } catch (error) {
    stopped = true;
    detachStream();
    if (workletNode) {
      try { workletNode.disconnect(); } catch { /* ignore */ }
    }
    if (silentGain) {
      try { silentGain.disconnect(); } catch { /* ignore */ }
    }
    await ctx.close().catch(() => undefined);
    throw error;
  }

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      ctx.removeEventListener("statechange", onContextStateChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (wakeLock && !wakeLock.released) {
        await wakeLock.release().catch(() => undefined);
      }
      wakeLock = null;
      detachStream();
      if (workletNode) {
        workletNode.port.onmessage = null;
        try { workletNode.disconnect(); } catch { /* ignore */ }
        workletNode = null;
      }
      if (silentGain) {
        try { silentGain.disconnect(); } catch { /* ignore */ }
        silentGain = null;
      }
      await ctx.close().catch(() => undefined);
    },
  };
}
