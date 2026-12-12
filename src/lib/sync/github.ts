/**
 * GitHub client for sync — the webview counterpart of Chronus's
 * `server/sync/github.ts`, and of `src-tauri/src/github.rs` which does the
 * actual HTTP (so the token, which lives in the OS credential store, never
 * reaches the webview).
 *
 * Semantics worth knowing:
 *   tree()      path → git blob sha, for everything under the default branch
 *   getText()   Raw media type, so files between 1 MB and 100 MB work
 *   putText()   carries the file's current sha; a stale sha is a 409
 *   getBinaryToFile() / putFile() stream megabyte books to/from disk without
 *                 crossing IPC
 */

import { invoke } from "@tauri-apps/api/core";

export interface GitHubErrorShape {
  status: number;
  message: string;
}

/** status 0 means no response at all (offline, timeout, bad proxy). */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export interface RepoInfo {
  name: string;
  defaultBranch: string;
  isPrivate: boolean;
}

export interface TreeInfo {
  files: Map<string, string>;
  truncated: boolean;
}

/** Per-call network options, taken from the proxy settings page. */
export interface NetOptions {
  proxy?: string | null;
  timeoutSecs?: number;
}

export interface GitHubClient {
  readonly name: string;
  repo(): Promise<RepoInfo>;
  tree(branch: string): Promise<TreeInfo>;
  getText(path: string): Promise<string | null>;
  /** Downloads into `destPath` atomically (temp file + rename). False when the path does not exist. */
  getBinaryToFile(path: string, destPath: string): Promise<boolean>;
  putText(path: string, content: string, sha: string | null, message: string): Promise<string>;
  putFile(path: string, localPath: string, sha: string | null, message: string): Promise<string>;
}

export interface GitHubOptions {
  owner: string;
  repo: string;
  net?: NetOptions;
}

/** Parse what the user types: "owner/repo", "https://github.com/owner/repo", trailing ".git". */
export function parseRepoSlug(input: string): { owner: string; repo: string } | null {
  let s = input.trim().replace(/\.git\/?$/, "").replace(/\/+$/, "");
  s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, "");
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(s);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** Token shape check before we even try the network with it. */
export function validTokenShape(token: string): boolean {
  return token.length >= 20 && token.length <= 255 && /^[\w-]+$/.test(token);
}

/** Tauri rejects with the serialized GitHubError struct; normalise to a class. */
function asGitHubError(err: unknown): GitHubError {
  if (err instanceof GitHubError) return err;
  if (typeof err === "object" && err !== null && "status" in err && "message" in err) {
    const { status, message } = err as GitHubErrorShape;
    return new GitHubError(typeof status === "number" ? status : 0, String(message));
  }
  if (typeof err === "string") return new GitHubError(0, err);
  return new GitHubError(0, err instanceof Error ? err.message : "同步失败");
}

export function createGitHub(opts: GitHubOptions): GitHubClient {
  const owner = opts.owner.trim();
  const repo = opts.repo.trim();
  const net = opts.net ?? {};
  // Books are megabytes; give those two calls a far longer leash than the
  // metadata-sized JSON requests.
  const bookNet = { ...net, timeoutSecs: net.timeoutSecs ?? 180 };
  const call = async <T>(command: string, args: Record<string, unknown>, callNet: NetOptions = net): Promise<T> => {
    try {
      return await invoke<T>(command, { owner, repo, opts: callNet, ...args });
    } catch (err) {
      throw asGitHubError(err);
    }
  };
  const info = async (): Promise<RepoInfo> => call<RepoInfo>("github_repo", {});
  return {
    name: `${owner}/${repo}`,
    repo: () => info(),
    tree: async (branch) => {
      const r = await call<TreeInfo>("github_tree", { branch });
      return { files: new Map(Object.entries(r.files)), truncated: r.truncated };
    },
    getText: (path) => call<string | null>("github_get_text", { path }),
    getBinaryToFile: async (path, destPath) =>
      (await call<number | null>("github_get_binary_to_file", { path, destPath }, bookNet)) !== null,
    putText: (path, content, sha, message) =>
      call<string>("github_put_text", { path, content, sha, message }),
    putFile: (path, localPath, sha, message) =>
      call<string>("github_put_file", { path, localPath, sha, message }, bookNet),
  };
}

// ---- secrets (thin wrappers over src-tauri/src/secrets.rs) ----

export const hasGitHubToken = (): Promise<boolean> => invoke<boolean>("secrets_has_github_token");
export const githubTokenHint = (): Promise<string | null> => invoke<string | null>("secrets_github_token_hint");
export const setGitHubToken = (token: string): Promise<void> => invoke<void>("secrets_set_github_token", { token });
export const clearGitHubToken = (): Promise<void> => invoke<void>("secrets_clear_github_token");
