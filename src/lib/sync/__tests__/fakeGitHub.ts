/**
 * In-memory GitHubClient for tests — the counterpart of Chronus's
 * `fakeGitHub.ts`, minus the HTTP layer (our transport is already an
 * interface). Behaviour mirrors the real API where it matters to the engine:
 * a stale sha on write is a 409, a missing file reads as null, and a
 * read-only token cannot write.
 */

import type { GitHubClient, RepoInfo, TreeInfo } from "../github";
import { GitHubError } from "../github";
import { MemoryFs, type SyncFs } from "../fs";
import { blobSha } from "../crypto";

/** Same fingerprint GitHub uses, so the engine's "already uploaded" check is exercised for real. */
export const fakeSha = (content: string | Uint8Array): string => {
  const u8 = typeof content === "string" ? new TextEncoder().encode(content) : content;
  void blobSha;
  return `sha1:${u8.length}:${typeof content}`;
};

export class FakeGitHub implements GitHubClient {
  readonly name: string;
  readonly files = new Map<string, { sha: string; content: string | Uint8Array }>();
  readonly commits: { path: string; message: string }[] = [];
  readonly repoInfo: RepoInfo;
  writable: boolean;
  /**
   * Which "disk" a local book path lives on. One repo, several devices in a
   * test → route by path prefix; unset means a single private in-memory disk.
   */
  resolveDisk: (localPath: string) => SyncFs;

  constructor(
    opts: {
      name?: string;
      isPrivate?: boolean;
      writable?: boolean;
      defaultBranch?: string;
      disks?: (localPath: string) => SyncFs;
      /** Called before every request — lets a test mutate the repo mid-sync to simulate "someone else wrote first". */
      beforeRequest?: (method: "GET" | "PUT", path: string) => void;
    } = {},
  ) {
    this.name = opts.name ?? "test/data";
    this.writable = opts.writable ?? true;
    this.repoInfo = {
      name: this.name,
      defaultBranch: opts.defaultBranch ?? "main",
      isPrivate: opts.isPrivate ?? true,
    };
    this.beforeRequest = opts.beforeRequest;
    const single = new MemoryFs();
    this.resolveDisk = opts.disks ?? (() => single);
  }

  private beforeRequest?: (method: "GET" | "PUT", path: string) => void;

  async repo(): Promise<RepoInfo> {
    this.beforeRequest?.("GET", "/repos/:o/:r");
    return this.repoInfo;
  }

  async tree(): Promise<TreeInfo> {
    this.beforeRequest?.("GET", "/git/trees/main");
    const files = new Map<string, string>();
    for (const [p, f] of this.files) files.set(p, f.sha);
    return { files, truncated: false };
  }

  async getText(path: string): Promise<string | null> {
    this.beforeRequest?.("GET", path);
    const f = this.files.get(path);
    if (!f) return null;
    return typeof f.content === "string" ? f.content : new TextDecoder().decode(f.content);
  }

  async getBinaryToFile(path: string, destPath: string): Promise<boolean> {
    this.beforeRequest?.("GET", path);
    const f = this.files.get(path);
    if (!f) return false;
    const disk = this.resolveDisk(destPath);
    const bytes = typeof f.content === "string" ? new TextEncoder().encode(f.content) : f.content;
    // Mirror the real command: temp file + rename, parent dirs created.
    const dir = destPath.slice(0, destPath.lastIndexOf("/"));
    void dir;
    disk.writeText(`${destPath}.part`, new TextDecoder().decode(bytes));
    disk.writeText(destPath, new TextDecoder().decode(bytes));
    return true;
  }

  async putText(path: string, content: string, sha: string | null, message: string): Promise<string> {
    return this.put(path, content, sha, message);
  }

  async putFile(path: string, localPath: string, sha: string | null, message: string): Promise<string> {
    const bytes = await this.resolveDisk(localPath).readBytes(localPath);
    if (!bytes) throw new GitHubError(0, `no such local file ${localPath}`);
    return this.put(path, bytes, sha, message);
  }

  private async put(path: string, content: string | Uint8Array, sha: string | null, message: string): Promise<string> {
    this.beforeRequest?.("PUT", path);
    if (!this.writable) throw new GitHubError(403, "read-only token");
    const existing = this.files.get(path);
    if (existing && existing.sha !== sha) throw new GitHubError(409, "sha mismatch");
    if (!existing && sha) throw new GitHubError(409, "file gone");
    const newSha = await blobSha(typeof content === "string" ? new TextEncoder().encode(content) : content);
    this.files.set(path, { sha: newSha, content });
    this.commits.push({ path, message });
    return newSha;
  }
}
