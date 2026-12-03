import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "../../registry/protocol";
import { notification } from "../../registry/protocol";

// ─────────────────────────────────────────────────────────────────────────────
// Shared by the link-key tests: a key directory like the engine's (0700, in the
// system temp folder, never the real ~/.moku), its key files, and the phone's
// proof, built here from the contract text with node:crypto.
// ─────────────────────────────────────────────────────────────────────────────

/** The id of the test build's key. */
export const KEY_ID = "0123456789abcdef";

/** The secret of the test build's key. */
export const KEY = "5f".repeat(32);

/** 14 days, the longest life of a key, in ms. */
export const LIFE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * A fresh key directory, mode 0700.
 *
 * @returns Its path.
 */
export function keyDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "moku-link-keys-"));
  chmodSync(directory, 0o700);
  return directory;
}

/**
 * Writes a key file, mode 0600, as the engine does.
 *
 * @param directory - The key directory.
 * @param until - The epoch ms the key ends at.
 * @param fields - Members to change.
 * @returns The path of the file.
 */
export function writeKey(
  directory: string,
  until: number,
  fields: Readonly<Record<string, unknown>> = {}
): string {
  const file = path.join(directory, `${KEY_ID}.json`);
  writeFileSync(file, JSON.stringify({ v: 1, key: KEY, until, ...fields }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

/** What a proof is made of. */
export type ProofParts = {
  readonly nonce: string;
  readonly address: string;
  readonly id?: string;
  readonly key?: string;
};

/**
 * The mac a phone answers a challenge with, independent of the code under test.
 *
 * @param parts - The nonce, the address dialled, and the key when it is not the test build's.
 * @returns 64 hex digits.
 */
export function macOf(parts: ProofParts): string {
  const { nonce, address, id = KEY_ID, key = KEY } = parts;
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(`moku-editor/link-key/v1\nphone\n${id}\n${nonce}\n${address}`)
    .digest("hex");
}

/**
 * The `editor`/`pair` notification of a phone whose build carries a key.
 *
 * @param key - What it sends as `key`.
 * @param appId - Its app id.
 * @returns The notification.
 */
export function pairWithKey(key: string = KEY_ID, appId = "com.mokulabs.timber.debug"): Message {
  return notification("editor", "pair", {
    code: "4821",
    device: { model: "SM-A266B", engine: "0.15.215+9c41e0", build: "debug-1", appId },
    key
  });
}
