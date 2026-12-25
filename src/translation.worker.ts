export type LocalTranslationModel = "hy-mt3" | "nllb";
export type NllbLanguage = "swe_Latn" | "eng_Latn" | "pes_Arab";

type LoadRequest = {
  type: "load";
  model: LocalTranslationModel;
};

type TranslateRequest = {
  type: "translate";
  id: string;
  text: string;
  source: NllbLanguage;
  target?: NllbLanguage;
  model: LocalTranslationModel;
};

type LoadedEngine = {
  model: LocalTranslationModel;
  pipe: any;
};

type NavigatorWithGpu = Navigator & {
  gpu?: {
    requestAdapter: () => Promise<{ features?: { has: (feature: string) => boolean } } | null>;
  };
};

let activeEngine: Promise<LoadedEngine> | null = null;
let activeModel: LocalTranslationModel | null = null;
let translateQueue: Promise<void> = Promise.resolve();

function createProgressTracker() {
  // transformers.js downloads several files (config, tokenizer, weight shards) in
  // parallel, each reporting its own 0-100% progress. Track bytes per file and report
  // one combined percentage, otherwise the displayed number jumps around as files interleave.
  const filesInFlight = new Map<string, { loaded: number; total: number }>();
  return (info: { status?: string; file?: string; progress?: number; loaded?: number; total?: number }) => {
    if (info.status !== "progress" && info.status !== "initiate") return;
    const key = info.file ?? "default";
    if (info.status === "initiate") {
      filesInFlight.set(key, { loaded: 0, total: 0 });
    } else if (info.total) {
      filesInFlight.set(key, { loaded: info.loaded ?? 0, total: info.total });
    }
    let loaded = 0;
    let total = 0;
    for (const file of filesInFlight.values()) {
      loaded += file.loaded;
      total += file.total;
    }
    const progress = total ? (loaded / total) * 100 : 0;
    postMessage({ type: "progress", progress });
  };
}

async function loadTranslator(model: LocalTranslationModel): Promise<LoadedEngine> {
  if (activeEngine && activeModel === model) {
    return activeEngine;
  }

  activeModel = model;
  const progress_callback = createProgressTracker();

  activeEngine = (async () => {
    const { pipeline } = await import("@huggingface/transformers");

    if (model === "hy-mt3") {
      const gpu = (navigator as NavigatorWithGpu).gpu;
      const adapter = gpu ? await gpu.requestAdapter().catch(() => null) : null;
      if (!adapter) {
        throw new Error("Tencent Hy-MT3 1.8B requires WebGPU to avoid high browser RAM usage. Switch to NLLB-200 600M for this device.");
      }
      const dtype = adapter.features?.has("shader-f16") ? "q4f16" : "q4";

      const pipe = await pipeline("text-generation", "jiangzhuo9357/Hy-MT3-1.8B-ONNX", {
        device: "webgpu",
        dtype,
        progress_callback,
      });
      return { model, pipe };
    }

    const pipe = await pipeline("translation", "Xenova/nllb-200-distilled-600M", {
      device: "wasm",
      dtype: "q4",
      progress_callback,
    });
    return { model, pipe };
  })().catch((error) => {
    activeEngine = null;
    activeModel = null;
    throw error;
  });

  return activeEngine;
}

async function runTranslate(engine: LoadedEngine, req: TranslateRequest): Promise<string> {
  const target: NllbLanguage = req.target ?? "pes_Arab";
  if (engine.model === "hy-mt3") {
    const targetName = target === "swe_Latn" ? "Swedish" : "Persian";
    const prompt = `Translate the following text into ${targetName}. Note that you should only output the translated result without any additional explanation:\n\n${req.text}`;
    const maxNewTokens = Math.min(512, Math.max(96, Math.ceil(req.text.length * 2.5)));
    const output = await engine.pipe([{ role: "user", content: prompt }], {
      max_new_tokens: maxNewTokens,
      do_sample: false,
    });
    const generated = output?.[0]?.generated_text;
    if (Array.isArray(generated)) {
      const last = generated[generated.length - 1];
      return String(last?.content ?? "").trim();
    }
    return String(generated ?? "").trim();
  }

  const output = await engine.pipe(req.text, {
    src_lang: req.source,
    tgt_lang: target,
  });
  return String(output?.[0]?.translation_text ?? "").trim();
}

self.onmessage = (event: MessageEvent<LoadRequest | TranslateRequest>) => {
  const data = event.data;
  translateQueue = translateQueue.then(async () => {
    try {
      const model = data.model ?? "hy-mt3";
      if (data.type === "load") {
        await loadTranslator(model);
        postMessage({ type: "ready", model });
        return;
      }
      const engine = await loadTranslator(model);
      const text = await runTranslate(engine, data);
      postMessage({ type: "translated", id: data.id, text });
    } catch (error) {
      postMessage({
        type: "error",
        message: error instanceof Error ? error.message : "Translation could not start.",
      });
    }
  });
};
