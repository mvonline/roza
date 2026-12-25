use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

use flate2::read::GzDecoder;
use tauri::{AppHandle, Emitter, Manager};
use tinyasr::{Event, Files, Models, Options, Session, Word};

const HF_MODELS_BASE: &str = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";
const VAD_FILE: &str = "silero_vad.onnx";
const SAMPLE_RATE: usize = 16_000;
const ROTATE_SOFT_SAMPLES: usize = 28 * SAMPLE_RATE;
const ROTATE_HARD_SAMPLES: usize = 36 * SAMPLE_RATE;
const MIN_SENTENCE_WORDS: usize = 6;
const MIN_SENTENCE_CHARS: usize = 35;
const MAX_SEGMENT_WORDS: usize = 36;
const MAX_SEGMENT_CHARS: usize = 240;
const SILENCE_FLUSH_DURATION: Duration = Duration::from_millis(2400);

#[derive(Clone, Copy)]
struct ModelSpec {
    file: &'static str,
    lang: &'static str,
    label: &'static str,
    approx_bytes: u64,
}

fn spec_for_language(language: &str) -> Result<ModelSpec, String> {
    match language {
        "sv-SE" => Ok(ModelSpec {
            file: "nl-sv-no-da-is-af.tzf",
            lang: "sv",
            label: "Swedish",
            approx_bytes: 38_300_000,
        }),
        "en-US" => Ok(ModelSpec {
            file: "en-ru-uk.tzf",
            lang: "en",
            label: "English",
            approx_bytes: 33_400_000,
        }),
        "fa-IR" => Ok(ModelSpec {
            file: "fa.tzf",
            lang: "fa",
            label: "Persian",
            approx_bytes: 35_800_000,
        }),
        other => Err(format!("Unsupported language: {other}")),
    }
}

enum WorkerCommand {
    Start {
        language: String,
        reply: mpsc::Sender<Result<(), String>>,
    },
    Audio(Vec<f32>),
    Stop {
        reply: mpsc::Sender<()>,
    },
    Unload,
}

pub struct AsrEngine {
    tx: SyncSender<WorkerCommand>,
}

impl AsrEngine {
    pub fn new(app: AppHandle) -> Self {
        // Bounded channel prevents unbounded RAM growth if audio arrives faster than decode.
        let (tx, rx) = mpsc::sync_channel::<WorkerCommand>(32);
        std::thread::Builder::new()
            .name("roza-tinyasr".into())
            .spawn(move || run_worker(app, rx))
            .expect("failed to spawn TinyASR worker thread");
        Self { tx }
    }

    pub fn start(&self, language: String) -> Result<(), String> {
        let (reply_tx, reply_rx) = mpsc::channel();
        self.tx
            .send(WorkerCommand::Start {
                language,
                reply: reply_tx,
            })
            .map_err(|_| "TinyASR worker is not running.".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "TinyASR worker exited unexpectedly.".to_string())?
    }

    pub fn push_audio(&self, pcm: Vec<f32>) {
        // Drop chunk rather than blocking the UI/IPC thread if the bounded queue is full.
        let _ = self.tx.try_send(WorkerCommand::Audio(pcm));
    }

    pub fn stop(&self) {
        let (reply_tx, reply_rx) = mpsc::channel();
        if self.tx.send(WorkerCommand::Stop { reply: reply_tx }).is_ok() {
            let _ = reply_rx.recv_timeout(Duration::from_secs(4));
        }
    }

    pub fn unload(&self) {
        let _ = self.tx.try_send(WorkerCommand::Unload);
    }
}

struct ProgressReader<R> {
    inner: R,
    loaded: u64,
    total: u64,
    label: String,
    last_emit: Instant,
    app: AppHandle,
}

impl<R: Read> Read for ProgressReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.loaded += n as u64;
        if n == 0 || self.last_emit.elapsed() >= Duration::from_millis(200) {
            self.last_emit = Instant::now();
            let loaded_mb = self.loaded as f64 / 1_000_000.0;
            let total_mb = self.total.max(self.loaded) as f64 / 1_000_000.0;
            let msg = format!(
                "Downloading {} speech model ({loaded_mb:.1} / {total_mb:.1} MB)…",
                self.label
            );
            let _ = self.app.emit("asr-status", msg);
        }
        Ok(n)
    }
}

fn ensure_downloaded_file(
    app: &AppHandle,
    models_dir: &Path,
    filename: &str,
    label: &str,
    approx_bytes: u64,
    emit_progress: bool,
) -> Result<PathBuf, String> {
    fs::create_dir_all(models_dir).map_err(|e| format!("Could not create models directory: {e}"))?;
    let target = models_dir.join(filename);
    if target.exists() && fs::metadata(&target).map(|m| m.len() > 0).unwrap_or(false) {
        return Ok(target);
    }

    let url = format!("{HF_MODELS_BASE}{filename}.gz");
    if emit_progress {
        let _ = app.emit(
            "asr-status",
            format!("Downloading {label} speech model…"),
        );
    }

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let response = client
        .get(&url)
        .send()
        .map_err(|e| format!("Could not download {filename}: {e}"))?;

    if !response.status().is_success() {
        return Err(format!("Download failed for {filename} (HTTP {}).", response.status()));
    }

    let total = response.content_length().unwrap_or(approx_bytes);
    let tmp = models_dir.join(format!("{filename}.tmp"));
    let mut out = File::create(&tmp).map_err(|e| format!("Could not write {filename}: {e}"))?;

    let copy_result = if emit_progress {
        let reader = ProgressReader {
            inner: response,
            loaded: 0,
            total,
            label: label.to_string(),
            last_emit: Instant::now(),
            app: app.clone(),
        };
        let mut decoder = GzDecoder::new(reader);
        io::copy(&mut decoder, &mut out)
    } else {
        let mut decoder = GzDecoder::new(response);
        io::copy(&mut decoder, &mut out)
    };

    if let Err(err) = copy_result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not unpack {filename}: {err}"));
    }

    drop(out);
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Could not save {filename}: {e}")
    })?;

    Ok(target)
}

fn format_words(words: &[Word]) -> String {
    let mut out = String::new();
    for w in words {
        if w.text.is_empty() {
            continue;
        }
        if w.text == "\n" || w.text == "\n\n" {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            continue;
        }
        if !out.is_empty() && !w.join && !out.ends_with(' ') {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn ends_with_sentence_punctuation(text: &str) -> bool {
    let trimmed = text.trim_end_matches(|c: char| matches!(c, '"' | '\'' | '”' | '’' | ')' | ']'));
    trimmed.ends_with(['.', '!', '?', '؟', '。', '…'])
}

struct SentenceBuffer {
    flushed_word_count: usize,
    pending_words: Vec<Word>,
    latest_partial: Vec<Word>,
    last_activity: Instant,
}

impl SentenceBuffer {
    fn new() -> Self {
        Self {
            flushed_word_count: 0,
            pending_words: Vec::new(),
            latest_partial: Vec::new(),
            last_activity: Instant::now(),
        }
    }

    fn emit_interim(&self, app: &AppHandle) {
        let mut combined = Vec::with_capacity(self.pending_words.len() + self.latest_partial.len());
        combined.extend(self.pending_words.iter().cloned());
        combined.extend(self.latest_partial.iter().cloned());
        let _ = app.emit("asr-interim", format_words(&combined));
    }

    fn flush(&mut self, app: &AppHandle) {
        if self.pending_words.is_empty() {
            return;
        }
        let text = format_words(&self.pending_words);
        self.flushed_word_count += self.pending_words.len();
        self.pending_words.clear();
        if !text.is_empty() {
            let _ = app.emit("asr-final", text);
        }
        self.emit_interim(app);
    }

    fn maybe_flush(&mut self, app: &AppHandle) {
        if self.pending_words.is_empty() {
            return;
        }
        let text = format_words(&self.pending_words);
        let word_count = self.pending_words.len();
        let is_complete = ends_with_sentence_punctuation(&text)
            && (word_count >= MIN_SENTENCE_WORDS || text.chars().count() >= MIN_SENTENCE_CHARS);
        let is_long =
            word_count >= MAX_SEGMENT_WORDS || text.chars().count() >= MAX_SEGMENT_CHARS;
        if is_complete || is_long {
            self.flush(app);
        }
    }

    fn handle_events(&mut self, app: &AppHandle, events: Vec<Event>) {
        for ev in events {
            match ev {
                Event::Partial { open, tail } => {
                    self.latest_partial.clear();
                    self.latest_partial.extend(open);
                    self.latest_partial.extend(tail);
                    if !self.latest_partial.is_empty() {
                        self.last_activity = Instant::now();
                    }
                    self.emit_interim(app);
                }
                Event::Commit(words) => {
                    if !words.is_empty() {
                        self.pending_words.extend(words);
                        self.last_activity = Instant::now();
                    }
                    self.latest_partial.clear();
                    self.maybe_flush(app);
                    self.emit_interim(app);
                }
                Event::Replace(words) => {
                    if words.len() > self.flushed_word_count {
                        self.pending_words = words[self.flushed_word_count..].to_vec();
                        self.last_activity = Instant::now();
                    }
                    self.latest_partial.clear();
                    self.maybe_flush(app);
                    self.emit_interim(app);
                }
                Event::Language(_) | Event::Eou { .. } => {}
            }
        }
    }

    fn flush_if_silent(&mut self, app: &AppHandle) {
        if !self.pending_words.is_empty()
            && self.latest_partial.is_empty()
            && self.last_activity.elapsed() >= SILENCE_FLUSH_DURATION
        {
            self.flush(app);
        }
    }

    fn is_idle(&self) -> bool {
        self.pending_words.is_empty() && self.latest_partial.is_empty()
    }
}

fn new_session<'m>(models: &'m Models, lang: &str) -> Session<'m> {
    let options = Options {
        start_lang: lang.to_string(),
        beam: 1,
        low_cpu: cfg!(any(target_os = "ios", target_os = "android")),
        ..Default::default()
    };
    Session::new(models, &[lang], options)
}

fn run_worker(app: AppHandle, rx: mpsc::Receiver<WorkerCommand>) {
    let models_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("roza"))
        .join("models");

    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 4))
        .unwrap_or(2);

    let mut loaded: Option<(String, Models)> = None;
    let mut pending_cmd: Option<WorkerCommand> = None;

    loop {
        let cmd = match pending_cmd.take() {
            Some(c) => c,
            None => match rx.recv() {
                Ok(c) => c,
                Err(_) => break,
            },
        };

        match cmd {
            WorkerCommand::Audio(_) => continue,
            WorkerCommand::Stop { reply } => {
                let _ = reply.send(());
                continue;
            }
            WorkerCommand::Unload => {
                loaded = None;
                let _ = app.emit("asr-event", "Native TinyASR model unloaded");
                continue;
            }
            WorkerCommand::Start { language, reply } => {
                let spec = match spec_for_language(&language) {
                    Ok(s) => s,
                    Err(e) => {
                        let _ = reply.send(Err(e));
                        continue;
                    }
                };

                let needs_load = loaded
                    .as_ref()
                    .map(|(file, _)| file != spec.file)
                    .unwrap_or(true);

                if needs_load {
                    // Drop the previous model before loading the new one to keep RAM minimal.
                    loaded = None;

                    let vad_path = match ensure_downloaded_file(
                        &app,
                        &models_dir,
                        VAD_FILE,
                        "VAD",
                        2_000_000,
                        false,
                    ) {
                        Ok(p) => p,
                        Err(e) => {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                    };

                    let asr_path = match ensure_downloaded_file(
                        &app,
                        &models_dir,
                        spec.file,
                        spec.label,
                        spec.approx_bytes,
                        true,
                    ) {
                        Ok(p) => p,
                        Err(e) => {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                    };

                    let _ = app.emit(
                        "asr-status",
                        format!("Loading native {} speech model…", spec.label),
                    );

                    let load_result = {
                        let asr_bytes = fs::read(&asr_path)
                            .map_err(|e| format!("Could not read {}: {e}", spec.file));
                        let vad_bytes = fs::read(&vad_path)
                            .map_err(|e| format!("Could not read {VAD_FILE}: {e}"));
                        match (asr_bytes, vad_bytes) {
                            (Ok(asr), Ok(vad)) => Models::load(Files {
                                asr: &asr,
                                vad: &vad,
                            })
                            .map_err(|e| format!("Could not load {} model: {e}", spec.label)),
                            (Err(e), _) | (_, Err(e)) => Err(e),
                        }
                    };

                    match load_result {
                        Ok(mut m) => {
                            m.set_threads(threads);
                            let _ = app.emit(
                                "asr-event",
                                format!("Native TinyASR ready ({} threads, {})", threads, spec.label),
                            );
                            loaded = Some((spec.file.to_string(), m));
                        }
                        Err(e) => {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                    }
                }

                let (_, ref models) = loaded.as_ref().unwrap();
                let mut session = new_session(models, spec.lang);

                let _ = app.emit("asr-status", "");
                let _ = reply.send(Ok(()));

                let mut buf = SentenceBuffer::new();
                let mut session_samples: usize = 0;

                loop {
                    match rx.recv_timeout(Duration::from_millis(250)) {
                        Ok(WorkerCommand::Audio(pcm)) => {
                            session_samples += pcm.len();
                            let events = session.push(&pcm);
                            buf.handle_events(&app, events);

                            let soft_rotate =
                                session_samples >= ROTATE_SOFT_SAMPLES && buf.is_idle();
                            let hard_rotate = session_samples >= ROTATE_HARD_SAMPLES;

                            if soft_rotate || hard_rotate {
                                let secs = session_samples / SAMPLE_RATE;
                                let final_events = session.finish();
                                buf.handle_events(&app, final_events);
                                buf.flush(&app);
                                drop(session);

                                session = new_session(models, spec.lang);
                                buf = SentenceBuffer::new();
                                session_samples = 0;
                                let _ = app.emit(
                                    "asr-event",
                                    format!("Native TinyASR session rotated after {secs}s"),
                                );
                            }
                        }
                        Ok(WorkerCommand::Stop { reply: stop_reply }) => {
                            let final_events = session.finish();
                            buf.handle_events(&app, final_events);
                            buf.flush(&app);
                            let _ = app.emit("asr-interim", "");
                            let _ = stop_reply.send(());
                            break;
                        }
                        Ok(other) => {
                            let final_events = session.finish();
                            buf.handle_events(&app, final_events);
                            buf.flush(&app);
                            let _ = app.emit("asr-interim", "");
                            pending_cmd = Some(other);
                            break;
                        }
                        Err(RecvTimeoutError::Timeout) => {
                            buf.flush_if_silent(&app);
                        }
                        Err(RecvTimeoutError::Disconnected) => {
                            let _ = session.finish();
                            return;
                        }
                    }
                }
            }
        }
    }
}
