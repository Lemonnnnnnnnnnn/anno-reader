//! GitHub token storage in the OS credential manager.
//!
//! The sync engine runs in the webview, but the token itself must never
//! cross the IPC bridge in plaintext. The frontend can only ask whether a
//! token exists and see its last four characters; the HTTP commands in
//! `github.rs` read the real value directly from the credential store.

use keyring::Entry;

/// Service name under which the credential is filed in the OS store.
const SERVICE: &str = "anno-reader.github";
/// The single account this app files the token under.
const ACCOUNT: &str = "sync";

fn entry() -> Result<Entry, String> {
    Entry::new(SERVICE, ACCOUNT).map_err(|e| format!("keyring unavailable: {}", e))
}

#[tauri::command]
pub async fn secrets_has_github_token() -> Result<bool, String> {
    Ok(matches!(entry()?.get_password(), Ok(_)))
}

/// Last four characters of the stored token, for display only.
#[tauri::command]
pub async fn secrets_github_token_hint() -> Result<Option<String>, String> {
    match entry()?.get_password() {
        Ok(token) => {
            let tail: String = token.chars().rev().take(4).collect::<String>().chars().rev().collect();
            Ok(Some(format!("····{tail}")))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Cannot read token: {}", e)),
    }
}

#[tauri::command]
pub async fn secrets_set_github_token(token: String) -> Result<(), String> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("Token is empty".to_string());
    }
    entry()?
        .set_password(&token)
        .map_err(|e| format!("Cannot save token: {}", e))
}

#[tauri::command]
pub async fn secrets_clear_github_token() -> Result<(), String> {
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("Cannot remove token: {}", e)),
    }
}

/// Read the token for one outbound request. Only `github.rs` calls this;
/// it is deliberately not a command.
pub fn read_token() -> Result<String, String> {
    entry()?
        .get_password()
        .map(|t| t.trim().to_string())
        .map_err(|e| match e {
            keyring::Error::NoEntry => "还没有配置同步".to_string(),
            other => format!("Cannot read token: {}", other),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Guards against silently regressing to the mock keystore: with no
    /// platform feature enabled, two `Entry::new` calls give two independent
    /// in-memory stores, so a save-then-read finds nothing (the v0.6.0 bug).
    #[test]
    fn round_trips_through_the_os_credential_store() {
        let token = format!("github_pat_test_{}", std::process::id());
        tauri::async_runtime::block_on(secrets_set_github_token(token.clone())).expect("set_password");
        assert!(tauri::async_runtime::block_on(secrets_has_github_token()).expect("has"));
        assert_eq!(read_token().expect("read"), token);
        let hint = tauri::async_runtime::block_on(secrets_github_token_hint())
            .expect("hint")
            .expect("hint value");
        assert!(hint.starts_with("····"));
        assert!(!hint.contains(&token));
        tauri::async_runtime::block_on(secrets_clear_github_token()).expect("clear");
        assert!(!tauri::async_runtime::block_on(secrets_has_github_token()).expect("has after clear"));
    }
}
