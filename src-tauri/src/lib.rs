mod asr;

use asr::AsrEngine;
use tauri::{ipc::InvokeBody, Manager, State};

#[tauri::command]
async fn asr_start(language: String, engine: State<'_, AsrEngine>) -> Result<(), String> {
    engine.start(language)
}

#[tauri::command]
fn asr_push_audio(request: tauri::ipc::Request<'_>, engine: State<'_, AsrEngine>) -> Result<(), String> {
    if let InvokeBody::Raw(bytes) = request.body() {
        if bytes.len() >= 4 {
            let sample_count = bytes.len() / 4;
            let mut pcm = Vec::with_capacity(sample_count);
            for chunk in bytes.chunks_exact(4) {
                pcm.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
            }
            engine.push_audio(pcm);
        }
    }
    Ok(())
}

#[tauri::command]
async fn asr_stop(engine: State<'_, AsrEngine>) -> Result<(), String> {
    engine.stop();
    Ok(())
}

#[tauri::command]
fn asr_unload(engine: State<'_, AsrEngine>) {
    engine.unload();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let engine = AsrEngine::new(app.handle().clone());
            app.manage(engine);

            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    use webkit2gtk::{PermissionRequestExt, SettingsExt, WebViewExt};
                    let wv = webview.inner();
                    if let Some(settings) = WebViewExt::settings(&wv) {
                        settings.set_enable_media_stream(true);
                        settings.set_enable_webaudio(true);
                    }
                    wv.connect_permission_request(|_, request| {
                        request.allow();
                        true
                    });
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            asr_start,
            asr_push_audio,
            asr_stop,
            asr_unload
        ])
        .run(tauri::generate_context!())
        .expect("error while running Roza");
}
