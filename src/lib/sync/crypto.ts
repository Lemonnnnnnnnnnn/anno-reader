/**
 * Hashing helpers for sync.
 *
 * GitHub's tree listing identifies files by git blob sha, so to skip
 * re-uploading a book that is already remote we compute the same fingerprint
 * locally: sha1("blob <len>\0" + bytes). Web Crypto has SHA-1.
 */

export async function blobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\u0000`);
  const buf = new Uint8Array(header.length + bytes.length);
  buf.set(header, 0);
  buf.set(bytes, header.length);
  return hex(await crypto.subtle.digest("SHA-1", buf));
}

export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Short random id for the device namespace (8 hex chars, like Chronus). */
export function randomHex(bytes = 4): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return hex(arr);
}

function hex(buf: ArrayBuffer | Uint8Array): string {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
}
