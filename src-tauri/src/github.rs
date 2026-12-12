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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepoInfo {
    pub name: String,
    pub default_branch: String,
    pub is_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeInfo {
    /// path → git blob sha, blobs only
    pub files: HashMap<String, String>,
    /// GitHub caps a recursive tree listing; when true the frontend must not
    /// trust the manifest as complete.
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct ContentsResponse {
    sha: Option<String>,
}

/// Network options the frontend supplies per call.
#[derive(Debug, Clone, Default, Deserialize)]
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
    Ok(parsed.sha.unwrap_or_default())
}
