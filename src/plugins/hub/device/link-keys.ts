/**
 * @file hub plugin — the link keys a `--debug --editor` build left on this computer (a contract with
 * the engine): `<directory>/<id>.json`, mode 0600 in a 0700 directory, `{ v: 1, key, until }`. A
 * file is read only when directory and file are the user's own and nobody else's, through one
 * descriptor that follows no link and waits for no writer; anything odd is no key. Synchronous, so a
 * pairing socket cannot close between the read and the answer. A key is never logged.
 */
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import type { Stats } from "node:fs";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isLinkKeyId } from "../protocol";

/** The longest life of a key, in ms (14 days). */
const MAX_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

/** How far the clock that wrote a key may be ahead, in ms (5 minutes). */
const CLOCK_SLACK_MS = 5 * 60 * 1000;

/** The largest key file, in bytes. */
const MAX_FILE_BYTES = 1024;

/** The permission bits of the group and of others. */
const SHARED_BITS = 0o077;

/** Read only, follow no link at the last step, and never wait for the writer of a pipe. */
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The secret of a key file: 32 bytes in lower-case hex. */
const KEY_TEXT = /^[0-9a-f]{64}$/;

/** A key file's content, checked. */
type StoredKey = { readonly key: string; readonly until: number };

/**
 * The directory of the link keys: the configured one, else the contract path `~/.moku/link-keys`
 * (read at each lookup).
 *
 * @param configured - config.linkKeys.
 * @returns The absolute directory.
 * @example
 * ```ts
 * linkKeysDirectory("/tmp/link-keys"); // "/tmp/link-keys"
 * ```
 */
export function linkKeysDirectory(configured: string | undefined): string {
  return configured ?? path.join(homedir(), ".moku", "link-keys");
}

/**
 * True when a directory or file belongs to the user and neither the group nor others may use it.
 *
 * @param stats - Its stats.
 * @param uid - The user.
 * @returns Whether it is private.
 */
function isPrivate(stats: Stats, uid: number): boolean {
  return stats.uid === uid && (stats.mode & SHARED_BITS) === 0;
}

/**
 * The text of a key file, through one descriptor: a private regular file of 1 to 1024 bytes.
 *
 * @param file - The path.
 * @param uid - The user.
 * @returns The text, or undefined when the file is not one the hub reads.
 * @throws {Error} When the file system refuses (missing, a symbolic link, no access).
 */
function privateText(file: string, uid: number): string | undefined {
  const descriptor = openSync(file, OPEN_FLAGS);
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || !isPrivate(stats, uid)) return undefined;
    if (stats.size === 0 || stats.size > MAX_FILE_BYTES) return undefined;

    const bytes = Buffer.alloc(MAX_FILE_BYTES);
    const read = readSync(descriptor, bytes, 0, MAX_FILE_BYTES, 0);
    return bytes.toString("utf8", 0, read);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The checked content of a key file.
 *
 * @param text - The file's text.
 * @returns The key and its end, or undefined when the content is not version 1 of the contract.
 * @throws {SyntaxError} When the text is not JSON.
 * @example
 * ```ts
 * storedKeyOf('{"v":2}'); // undefined
 * ```
 */
function storedKeyOf(text: string): StoredKey | undefined {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) return undefined;
  if (!("v" in value && "key" in value && "until" in value)) return undefined;

  const { v, key, until } = value;
  if (v !== 1 || typeof key !== "string" || !KEY_TEXT.test(key)) return undefined;
  return typeof until === "number" && Number.isSafeInteger(until) ? { key, until } : undefined;
}

/**
 * Reads the key file of an id: the steps of `readLinkKey` that may throw.
 *
 * @param directory - The key directory.
 * @param id - The key's id.
 * @param now - Epoch ms.
 * @returns The 32 key bytes, or undefined.
 * @throws {Error} When the file system refuses or the text is not JSON.
 */
function lookUp(directory: string, id: string, now: number): Buffer | undefined {
  // Nobody to compare the owner with (Windows): no key is usable.
  const uid = process.getuid?.();
  if (uid === undefined || !isLinkKeyId(id)) return undefined;

  // The directory itself, not what a link points at.
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || !isPrivate(stats, uid)) return undefined;

  const file = path.join(directory, `${id}.json`);
  const text = privateText(file, uid);
  const stored = text === undefined ? undefined : storedKeyOf(text);
  if (stored === undefined) return undefined;

  // Over: a good file of the contract that nobody needs any more.
  if (stored.until <= now) {
    unlinkSync(file);
    return undefined;
  }
  return stored.until > now + MAX_LIFE_MS + CLOCK_SLACK_MS
    ? undefined
    : Buffer.from(stored.key, "hex");
}

/**
 * The secret of a link key, read now: directory and file private to the user, no symbolic link, a
 * regular file of at most 1 KiB, valid, and `now < until ≤ now + 14 days` (and 5 minutes of clock
 * slack). An otherwise valid file whose time is over is deleted. Never throws.
 *
 * @param directory - The key directory.
 * @param id - The key's id.
 * @param now - Epoch ms.
 * @returns The 32 key bytes, or undefined when there is no usable key.
 * @example
 * ```ts
 * readLinkKey("/tmp/link-keys", "../../etc/passwd", 1_800_000_000_000); // undefined: not an id
 * ```
 */
export function readLinkKey(directory: string, id: string, now: number): Buffer | undefined {
  try {
    return lookUp(directory, id, now);
  } catch {
    // A missing, unreadable, linked or broken file is no key; the phone goes by its code.
    return undefined;
  }
}

/**
 * The mac of a text under a link key, as the phone must send it.
 *
 * @param key - The 32 key bytes.
 * @param text - The proof text (`linkProofText`).
 * @returns HMAC-SHA256 in hex, 64 digits.
 * @example
 * ```ts
 * proofOf(Buffer.alloc(32), "").length; // 64
 * ```
 */
export function proofOf(key: Buffer, text: string): string {
  return createHmac("sha256", key).update(text, "utf8").digest("hex");
}
