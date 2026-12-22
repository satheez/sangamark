//! Sangamark for Mac and Windows: the web interface in a native window, an
//! offline copy in a local SQLite database, and secrets in the system keychain
//! (macOS Keychain, Windows Credential Manager).

use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const SERVICE: &str = "dev.satheez.sangamark";

fn entry(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, key).map_err(|e| e.to_string())
}

// The keychain can stop to ask the person for permission, so these run off the main thread:
// otherwise the whole window freezes behind the system's prompt.

/// Reads a secret (sign-in token, offline-copy key). None when it is not set.
#[tauri::command(async)]
fn secret_get(key: String) -> Result<Option<String>, String> {
    match entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
fn secret_set(key: String, value: String) -> Result<(), String> {
    entry(&key)?.set_password(&value).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn secret_delete(key: String) -> Result<(), String> {
    match entry(&key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Shows the system Save window and writes the document there. False when cancelled.
#[tauri::command]
async fn save_text_file(app: tauri::AppHandle, name: String, contents: String) -> Result<bool, String> {
    let picked = app
        .dialog()
        .file()
        .set_file_name(&name)
        .add_filter("Markdown", &["md"])
        .blocking_save_file();
    let Some(file) = picked else { return Ok(false) };
    let path = file.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, contents).map_err(|e| format!("The file could not be saved: {e}"))?;
    Ok(true)
}

/// Opens a link from a document in the default browser or mail app. Nothing else can be opened.
#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let lower = url.to_ascii_lowercase();
    if !["https://", "http://", "mailto:"].iter().any(|scheme| lower.starts_with(scheme)) {
        return Err("This kind of link can't be opened".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            secret_get,
            secret_set,
            secret_delete,
            save_text_file,
            open_external
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sangamark");
}
