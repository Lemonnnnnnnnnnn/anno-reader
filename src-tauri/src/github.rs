//! GitHub REST transport for sync — the Tauri counterpart of the frontend's
//! `lib/sync/github.ts`.
//!
//! Only the handful of endpoints sync needs:
//!   GET  /repos/{o}/{r}                        repo info (default branch, is private)
//!   GET  /repos/{o}/{r}/git/trees/{ref}?recursive=1   file manifest (path → blob sha)
//!   GET  /repos/{o}/{r}/contents/{path}        file body (Raw media type: 1–100 MB works)
//!   PUT  /repos/{o}/{r}/contents/{path}        write a file; must carry the current sha or 409
//!
//! Everything here is a thin, token-aware HTTP shim. Merge logic, watermarks
//! and record encoding live in the frontend; the only reason this is Rust and
//! not `fetch` is that the token is read from the OS credential store and
//! never handed to the webview.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::secrets::read_token;

const GITHUB_API: &str = "https://api.github.com";
const API_VERSION: &str = "2022-11-28";
/// Default per-request timeout. Book downloads/uploads pass their own.
const DEFAULT_TIMEOUT_SECS: u64 = 30;

/// Structured error so the frontend can branch on `status` the way Chronus
/// does: 0 = no response (offline/timeout), 409 = sha mismatch, 401/403/404
/// = token/repo problems.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubError {
    pub status: u16,
    pub message: String,
}

impl GitHubError {
    fn offline(detail: impl std::fmt::Display) -> Self {
        Self {
            status: 0,
            message: format!("连接不上 GitHub，请检查网络：{detail}"),
        }
    }
}

/// serde camelCase on purpose: Tauri converts top-level command *argument
/// names* but not the fields of structs passed through them — without this
/// the webview reads `default_branch` as `defaultBranch: undefined`, which
/// broke the branch lookup and made every repo look public.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub name: String,
    pub default_branch: String,
    pub is_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeInfo {
    /// path → git blob sha, blobs only
    pub files: HashMap<String, String>,
    /// GitHub caps a recursive tree listing; when true the frontend must not
    /// trust the manifest as complete.
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct ContentsResponse {
    content: Option<ContentSha>,
}

#[derive(Debug, Clone, Deserialize)]
struct ContentSha {
    sha: Option<String>,
}

/// Network options the frontend supplies per call.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetOptions {
    /// e.g. "http://127.0.0.1:7890" — the proxy page's setting.
    pub proxy: Option<String>,
    pub timeout_secs: Option<u64>,
}

fn describe(status: u16, body: &str) -> String {
    let upstream = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(String::from))
        .unwrap_or_default();
    if status == 401 {
        return "GitHub 不认这枚令牌，它可能填错了或者已被吊销".to_string();
    }
    if status == 403 {
        return if upstream.to_lowercase().contains("rate limit") {
            "GitHub 的接口调用次数用完了，过一个小时再同步".to_string()
        } else {
            format!(
                "这枚令牌没有读写数据仓库的权限。请确认授权时选中了该仓库，并把 Contents 设为 Read and write{}",
                if upstream.is_empty() { String::new() } else { format!("：{upstream}") }
            )
        };
    }
    if status == 404 {
        return "找不到数据仓库，或者这枚令牌没有权限访问它。请确认授权时选中了该仓库".to_string();
    }
    if status == 409 {
        return "GitHub 上的文件刚被别处改过，再同步一次就好".to_string();
    }
    if status == 422 {
        return format!("GitHub 不接受这次写入{}", if upstream.is_empty() { String::new() } else { format!("：{upstream}") });
    }
    format!("GitHub 返回了 {status}{}", if upstream.is_empty() { String::new() } else { format!("：{upstream}") })
}

fn build_client(opts: &NetOptions) -> Result<reqwest::Client, GitHubError> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(opts.timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS).max(1)))
        .user_agent("anno-reader");
    if let Some(proxy) = opts.proxy.as_deref().filter(|p| !p.trim().is_empty()) {
        let proxy = reqwest::Proxy::all(proxy.trim()).map_err(|e| GitHubError::offline(format!("proxy: {e}")))?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|e| GitHubError::offline(e))
}

fn encode_path(path: &str) -> String {
    path.split('/').map(urlencoding::encode).collect::<Vec<_>>().join("/")
}

async fn call(
    opts: &NetOptions,
    method: reqwest::Method,
    path: &str,
    accept: &str,
    body: Option<Vec<u8>>,
) -> Result<(u16, Vec<u8>), GitHubError> {
    let token = read_token().map_err(|m| GitHubError { status: 0, message: m })?;
    let client = build_client(opts)?;
    let url = format!("{GITHUB_API}{path}");
    let mut request = client
        .request(method, &url)
        .header("authorization", format!("Bearer {token}"))
        .header("accept", accept)
        .header("x-github-api-version", API_VERSION);
    if let Some(body) = body {
        request = request.header("content-type", "application/json").body(body);
    }
    let response = request.send().await.map_err(|e| GitHubError::offline(e))?;
    let status = response.status();
    let status = status.as_u16();
    let bytes = response.bytes().await.map_err(|e| GitHubError::offline(e))?;
    Ok((status, bytes.to_vec()))
}

fn parse_repo(owner: &str, repo: &str) -> String {
    format!("/repos/{}/{}", urlencoding::encode(owner), urlencoding::encode(repo))
}

/// `owner/repo` as the user typed it, trimmed of a github.com URL prefix.
#[tauri::command]
pub async fn github_repo(owner: String, repo: String, opts: Option<NetOptions>) -> Result<RepoInfo, GitHubError> {
    let opts = opts.unwrap_or_default();
    let path = parse_repo(owner.trim(), repo.trim());
    let (status, body) = call(&opts, reqwest::Method::GET, &path, "application/vnd.github+json", None).await?;
    if !(200..300).contains(&status) {
        return Err(GitHubError { status, message: describe(status, &String::from_utf8_lossy(&body)) });
    }
    let v: Value = serde_json::from_slice(&body).map_err(|e| GitHubError::offline(e))?;
    Ok(RepoInfo {
        name: v.get("full_name").and_then(|n| n.as_str()).unwrap_or_default().to_string(),
        default_branch: v
            .get("default_branch")
            .and_then(|b| b.as_str())
            .unwrap_or("main")
            .to_string(),
        is_private: v.get("private").and_then(|p| p.as_bool()).unwrap_or(false),
    })
}

#[tauri::command]
pub async fn github_tree(
    owner: String,
    repo: String,
    branch: String,
    opts: Option<NetOptions>,
) -> Result<TreeInfo, GitHubError> {
    let opts = opts.unwrap_or_default();
    let path = format!("{}/git/trees/{}?recursive=1", parse_repo(owner.trim(), repo.trim()), urlencoding::encode(branch.trim()));
    let (status, body) = call(&opts, reqwest::Method::GET, &path, "application/vnd.github+json", None).await?;
    // Empty repo → 409, missing branch → 404: both mean "no files yet".
    if status == 404 || status == 409 {
        return Ok(TreeInfo { files: HashMap::new(), truncated: false });
    }
    if !(200..300).contains(&status) {
        return Err(GitHubError { status, message: describe(status, &String::from_utf8_lossy(&body)) });
    }
    let v: Value = serde_json::from_slice(&body).map_err(|e| GitHubError::offline(e))?;
    let mut files = HashMap::new();
    if let Some(items) = v.get("tree").and_then(|t| t.as_array()) {
        for item in items {
            if item.get("type").and_then(|t| t.as_str()) == Some("blob") {
                if let (Some(p), Some(s)) = (
                    item.get("path").and_then(|p| p.as_str()),
                    item.get("sha").and_then(|s| s.as_str()),
                ) {
                    files.insert(p.to_string(), s.to_string());
                }
            }
        }
    }
    Ok(TreeInfo {
        files,
        truncated: v.get("truncated").and_then(|t| t.as_bool()).unwrap_or(false),
    })
}

/// Fetch a text file. `None` when it does not exist.
#[tauri::command]
pub async fn github_get_text(
    owner: String,
    repo: String,
    path: String,
    opts: Option<NetOptions>,
) -> Result<Option<String>, GitHubError> {
    let opts = opts.unwrap_or_default();
    let url = format!("{}/contents/{}", parse_repo(owner.trim(), repo.trim()), encode_path(path.trim()));
    let (status, body) = call(&opts, reqwest::Method::GET, &url, "application/vnd.github.raw+json", None).await?;
    if status == 404 {
        return Ok(None);
    }
    if !(200..300).contains(&status) {
        return Err(GitHubError { status, message: describe(status, &String::from_utf8_lossy(&body)) });
    }
    Ok(Some(String::from_utf8_lossy(&body).into_owned()))
}

/// Fetch a binary file straight to `dest_path` (books are megabytes; they
/// must not make a round trip through IPC). `None` when it does not exist.
/// Returns the number of bytes written.
#[tauri::command]
pub async fn github_get_binary_to_file(
    owner: String,
    repo: String,
    path: String,
    dest_path: String,
    opts: Option<NetOptions>,
) -> Result<Option<u64>, GitHubError> {
    let opts = opts.unwrap_or_default();
    let url = format!("{}/contents/{}", parse_repo(owner.trim(), repo.trim()), encode_path(path.trim()));
    let (status, body) = call(&opts, reqwest::Method::GET, &url, "application/vnd.github.raw+json", None).await?;
    if status == 404 {
        return Ok(None);
    }
    if !(200..300).contains(&status) {
        return Err(GitHubError { status, message: describe(status, &String::from_utf8_lossy(&body)) });
    }
    if let Some(parent) = Path::new(&dest_path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| GitHubError::offline(format!("mkdir: {e}")))?;
    }
    // Write to a temp sibling and rename so a crash mid-write never leaves a
    // half book that the sha reconciliation would then treat as "different".
    let tmp = format!("{dest_path}.part");
    std::fs::write(&tmp, &body).map_err(|e| GitHubError::offline(format!("write: {e}")))?;
    std::fs::rename(&tmp, &dest_path).map_err(|e| GitHubError::offline(format!("rename: {e}")))?;
    Ok(Some(body.len() as u64))
}

/// Create or overwrite a text file. `sha` must be the file's current blob
/// sha (null to create). Returns the new sha.
#[tauri::command]
pub async fn github_put_text(
    owner: String,
    repo: String,
    path: String,
    content: String,
    sha: Option<String>,
    message: String,
    opts: Option<NetOptions>,
) -> Result<String, GitHubError> {
    put_contents(owner, repo, path, content.into_bytes(), sha, message, opts).await
}

/// Same as `github_put_text` but reads the bytes from a local file so large
/// books never cross IPC.
#[tauri::command]
pub async fn github_put_file(
    owner: String,
    repo: String,
    path: String,
    local_path: String,
    sha: Option<String>,
    message: String,
    opts: Option<NetOptions>,
) -> Result<String, GitHubError> {
    let bytes = std::fs::read(&local_path).map_err(|e| GitHubError::offline(format!("read {}: {e}", local_path)))?;
    put_contents(owner, repo, path, bytes, sha, message, opts).await
}

async fn put_contents(
    owner: String,
    repo: String,
    path: String,
    bytes: Vec<u8>,
    sha: Option<String>,
    message: String,
    opts: Option<NetOptions>,
) -> Result<String, GitHubError> {
    let opts = opts.unwrap_or_default();
    let url = format!("{}/contents/{}", parse_repo(owner.trim(), repo.trim()), encode_path(path.trim()));
    let mut payload = serde_json::json!({
        "message": message,
        "content": base64::engine::general_purpose::STANDARD.encode(&bytes),
    });
    if let Some(sha) = sha.filter(|s| !s.is_empty()) {
        payload["sha"] = Value::String(sha);
    }
    let body = serde_json::to_vec(&payload).map_err(|e| GitHubError::offline(e))?;
    let (status, resp) = call(&opts, reqwest::Method::PUT, &url, "application/vnd.github+json", Some(body)).await?;
    if !(200..300).contains(&status) {
        return Err(GitHubError { status, message: describe(status, &String::from_utf8_lossy(&resp)) });
    }
    let parsed: ContentsResponse = serde_json::from_slice(&resp).map_err(|e| GitHubError::offline(e))?;
    // The engine caches the returned sha to skip future re-uploads; an empty
    // one would make every sync rewrite the same file, so refuse rather than
    // degrade silently.
    parsed
        .content
        .and_then(|c| c.sha)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| GitHubError { status: 0, message: "GitHub 写入响应里没有返回文件 sha".to_string() })
}

#[cfg(test)]
mod smoke {
    //! End-to-end check of this module against the real GitHub API.
    //!
    //! Ignored by default; run it with a scratch private repo:
    //!
    //!   ANNO_SYNC_SMOKE=1 ANNO_SYNC_TOKEN=… ANNO_SYNC_REPO=owner/repo \
    //!     cargo test --lib github::smoke -- --ignored
    //!
    //! It stores the token in the OS credential store first, so it also
    //! exercises the keyring integration the commands depend on. Created
    //! files are left in the scratch repo for inspection; clean it with the
    //! API afterwards if you care.

    use super::*;

    fn smoke_env() -> Option<(String, String, String)> {
        if std::env::var("ANNO_SYNC_SMOKE").ok()?.trim() != "1" {
            return None;
        }
        let token = std::env::var("ANNO_SYNC_TOKEN").expect("ANNO_SYNC_TOKEN");
        let repo = std::env::var("ANNO_SYNC_REPO").expect("ANNO_SYNC_REPO");
        let (owner, name) = repo.split_once('/').expect("ANNO_SYNC_REPO as owner/repo");
        Some((token, owner.to_string(), name.to_string()))
    }

    #[test]
    #[ignore = "hits the real GitHub API; run explicitly with ANNO_SYNC_SMOKE=1 + ANNO_SYNC_TOKEN/REPO"]
    fn exercises_repo_tree_get_put_409_and_binary_roundtrip() {
        let Some((token, owner, repo)) = smoke_env() else {
            eprintln!("skipping: ANNO_SYNC_SMOKE not set");
            return;
        };

        // Token through the real credential store, exactly like the app.
        tauri::async_runtime::block_on(crate::secrets::secrets_set_github_token(token.clone()))
            .expect("store token");

        let opts = NetOptions::default();
        // Unique per run so re-runs never trip over leftovers from a
        // previously aborted attempt.
        let ns = format!("smoke/{}", std::process::id());

        // repo info: must be a private repo the token can see
        let info = tauri::async_runtime::block_on(github_repo(owner.clone(), repo.clone(), Some(opts.clone())))
            .expect("repo info");
        assert!(info.is_private, "scratch repo must be private");
        assert!(!info.default_branch.is_empty());

        // tree starts empty for this run's namespace
        let tree = tauri::async_runtime::block_on(github_tree(owner.clone(), repo.clone(), info.default_branch.clone(), Some(opts.clone())))
            .expect("tree");
        assert!(!tree.files.contains_key(&format!("{ns}/hello.txt")));

        // create + read back text (also covers non-ASCII through raw media type)
        let sha = tauri::async_runtime::block_on(github_put_text(
            owner.clone(), repo.clone(), format!("{ns}/hello.txt").into(),
            "你好 anno-reader".into(), None, "smoke: create".into(), Some(opts.clone()),
        ))
        .expect("put text");
        assert!(!sha.is_empty());
        let text = tauri::async_runtime::block_on(github_get_text(owner.clone(), repo.clone(), format!("{ns}/hello.txt").into(), Some(opts.clone())))
            .expect("get text");
        assert_eq!(text.as_deref(), Some("你好 anno-reader"));

        // missing file reads as None, not an error
        let missing = tauri::async_runtime::block_on(github_get_text(owner.clone(), repo.clone(), format!("{ns}/missing.txt").into(), Some(opts.clone())))
            .expect("get missing");
        assert!(missing.is_none());

        // stale sha must be a 409, not a silent overwrite
        let err = tauri::async_runtime::block_on(github_put_text(
            owner.clone(), repo.clone(), format!("{ns}/hello.txt").into(),
            "clobber".into(), Some("deadbeef".repeat(5)), "smoke: conflict".into(), Some(opts.clone()),
        ))
        .expect_err("stale sha must fail");
        assert_eq!(err.status, 409, "expected 409, got: {:?}", err);

        // correct sha updates fine
        let _ = tauri::async_runtime::block_on(github_put_text(
            owner.clone(), repo.clone(), format!("{ns}/hello.txt").into(),
            "updated".into(), Some(sha), "smoke: update".into(), Some(opts.clone()),
        ))
        .expect("update with fresh sha");

        // >1 MB text via the raw media type (the default JSON media type
        // would refuse; this is the boundary that bit notes.json-sized files)
        let big: String = "x".repeat(1_200_000);
        tauri::async_runtime::block_on(github_put_text(
            owner.clone(), repo.clone(), format!("{ns}/big.txt").into(), big.clone(), None, "smoke: big".into(), Some(opts.clone()),
        ))
        .expect("put 1.2MB");
        let got = tauri::async_runtime::block_on(github_get_text(owner.clone(), repo.clone(), format!("{ns}/big.txt").into(), Some(opts.clone())))
            .expect("get 1.2MB")
            .expect("content");
        assert_eq!(got.len(), big.len());

        // binary round-trip through local files (books-sized, ~2 MB)
        let dir = std::env::temp_dir().join(format!("anno-sync-smoke-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("book.bin");
        let bytes: Vec<u8> = (0..2_000_000u32).map(|i| (i * 7 % 251) as u8).collect();
        std::fs::write(&src, &bytes).unwrap();
        tauri::async_runtime::block_on(github_put_file(
            owner.clone(), repo.clone(), format!("{ns}/book.bin").into(),
            src.to_string_lossy().into(), None, "smoke: binary".into(), Some(opts.clone()),
        ))
        .expect("put file");
        let dest = dir.join("downloaded.bin");
        let ok = tauri::async_runtime::block_on(github_get_binary_to_file(
            owner.clone(), repo.clone(), format!("{ns}/book.bin").into(),
            dest.to_string_lossy().into(), Some(opts.clone()),
        ))
        .expect("get binary to file");
        assert_eq!(ok, Some(bytes.len() as u64));
        assert_eq!(std::fs::read(&dest).unwrap(), bytes);

        // tree now lists everything we made
        let tree = tauri::async_runtime::block_on(github_tree(owner.clone(), repo.clone(), info.default_branch.clone(), Some(opts)))
            .expect("tree after writes");
        for name in ["hello.txt", "big.txt", "book.bin"] {
            let p = format!("{ns}/{name}");
            assert!(tree.files.contains_key(&p), "tree missing {p}");
        }

        tauri::async_runtime::block_on(crate::secrets::secrets_clear_github_token()).expect("clear token");
        std::fs::remove_dir_all(&dir).ok();
    }
}
