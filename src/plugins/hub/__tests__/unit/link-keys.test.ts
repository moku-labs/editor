import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proofOf, readLinkKey } from "../../device/link-keys";
import { KEY, KEY_ID, keyDirectory, LIFE_MS, macOf, writeKey } from "../link-key-helpers";

// A test cannot chown a file to another user: the owner the hub sees on the opened file is shifted
// here, and the directory (lstat) is left as it is.
const owner = vi.hoisted(() => ({ fileShift: 0 }));

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fstatSync: (descriptor: number) => {
      const stats = actual.fstatSync(descriptor);
      return Object.assign(Object.create(stats) as typeof stats, {
        uid: stats.uid + owner.fileShift
      });
    }
  };
});

// ─────────────────────────────────────────────────────────────────────────────
// Reading a key file: only the engine's own file (own uid, 0600 in 0700, no
// link, regular, small, valid, not over its time) is a key; anything else is
// none, and nothing throws.
// ─────────────────────────────────────────────────────────────────────────────

const NOW = 1_800_000_000_000;

/** The clock slack of a key's end, in ms. */
const SLACK_MS = 5 * 60 * 1000;

let directory: string;

beforeEach(() => {
  directory = keyDirectory();
});

afterEach(() => {
  owner.fileShift = 0;
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Reads the test build's key now.
 *
 * @returns The key in hex, or undefined.
 */
function read(): string | undefined {
  return readLinkKey(directory, KEY_ID, NOW)?.toString("hex");
}

describe("readLinkKey", () => {
  it("answers the 32 key bytes of a good file, and leaves the file", () => {
    const file = writeKey(directory, NOW + 1000);

    expect(read()).toBe(KEY);
    expect(existsSync(file)).toBe(true);
  });

  it("answers none for an unknown id, a missing directory, and an id that is a path", () => {
    expect(read()).toBeUndefined();
    expect(readLinkKey(path.join(directory, "none"), KEY_ID, NOW)).toBeUndefined();

    const outside = path.join(directory, "keys");
    mkdirSync(outside, { mode: 0o700 });
    const file = writeKey(directory, NOW + 1000);
    renameSync(file, path.join(directory, "x.json"));
    expect(readLinkKey(outside, "../x", NOW)).toBeUndefined();
  });

  it.each([0o640, 0o604, 0o620])("refuses a file others may use (mode %o)", mode => {
    chmodSync(writeKey(directory, NOW + 1000), mode);

    expect(read()).toBeUndefined();
  });

  it.each([0o750, 0o705, 0o770])("refuses a directory others may use (mode %o)", mode => {
    writeKey(directory, NOW + 1000);
    chmodSync(directory, mode);

    expect(read()).toBeUndefined();
  });

  it("refuses a file that is a symbolic link to a good key", () => {
    const file = writeKey(directory, NOW + 1000);
    const target = path.join(directory, "target.json");
    renameSync(file, target);
    symlinkSync(target, file);

    expect(read()).toBeUndefined();
  });

  it("refuses a directory that is a symbolic link to a good one", () => {
    writeKey(directory, NOW + 1000);
    const link = path.join(directory, "link");
    symlinkSync(directory, link);

    expect(readLinkKey(link, KEY_ID, NOW)).toBeUndefined();
  });

  it("refuses a file or a directory of another user, and any file where there are no users", () => {
    writeKey(directory, NOW + 1000);
    const uid = process.getuid?.() ?? 0;
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    expect(read()).toBeUndefined();

    getuid.mockRestore();
    expect(read()).toBe(KEY);
    vi.stubGlobal("process", { getuid: undefined });
    const none = read();
    vi.unstubAllGlobals();
    expect(none).toBeUndefined();
  });

  it("refuses a file of another user in a directory of the user's own", () => {
    writeKey(directory, NOW + 1000);
    owner.fileShift = 1;
    const other = read();
    owner.fileShift = 0;

    expect(other).toBeUndefined();
    expect(read()).toBe(KEY);
  });

  it("refuses what is not a regular file: a directory, and a pipe without waiting for a writer", () => {
    const file = path.join(directory, `${KEY_ID}.json`);
    mkdirSync(file, { mode: 0o700 });
    expect(read()).toBeUndefined();

    rmSync(file, { recursive: true });
    execFileSync("/usr/bin/mkfifo", ["-m", "600", file]);
    expect(read()).toBeUndefined();
  });

  it("refuses an empty file and one over 1 KiB, and takes one of exactly 1 KiB", () => {
    const file = writeKey(directory, NOW + 1000);
    const text = JSON.stringify({ v: 1, key: KEY, until: NOW + 1000 });
    writeFileSync(file, text.padEnd(1024));
    expect(read()).toBe(KEY);
    writeFileSync(file, text.padEnd(1025));
    expect(read()).toBeUndefined();
    writeFileSync(file, "");
    expect(read()).toBeUndefined();
  });

  it.each([
    ["another version", { v: 2 }],
    ["a short key", { key: "5f" }],
    ["an upper-case key", { key: "5F".repeat(32) }],
    ["no key", { key: undefined }],
    ["a text as its end", { until: String(NOW + 1000) }],
    ["no end", { until: undefined }]
  ])("refuses %s, and leaves the file", (_name, fields) => {
    const file = writeKey(directory, NOW + 1000, fields);

    expect(read()).toBeUndefined();
    expect(existsSync(file)).toBe(true);
  });

  it.each(["not json", "null", "[]", "5"])("refuses the text %s", text => {
    writeFileSync(writeKey(directory, NOW + 1000), text);

    expect(read()).toBeUndefined();
  });

  it("deletes a file whose time is over, and a key lives until its last ms", () => {
    const file = writeKey(directory, NOW + 1);
    expect(read()).toBe(KEY);

    writeKey(directory, NOW);
    expect(read()).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it("does not delete an expired file it refuses for another reason", () => {
    const file = writeKey(directory, NOW - 1, { key: "5f" });
    expect(read()).toBeUndefined();
    chmodSync(writeKey(directory, NOW - 1), 0o640);
    expect(read()).toBeUndefined();

    expect(existsSync(file)).toBe(true);
  });

  it("refuses an end more than 14 days and the clock slack ahead, and keeps the file", () => {
    const file = writeKey(directory, NOW + LIFE_MS + SLACK_MS);
    expect(read()).toBe(KEY);

    writeKey(directory, NOW + LIFE_MS + SLACK_MS + 1);
    expect(read()).toBeUndefined();
    expect(existsSync(file)).toBe(true);
  });

  it("closes what it opened, also on a refusal", () => {
    chmodSync(writeKey(directory, NOW + 1000), 0o640);
    const before = readdirSync("/dev/fd").length;

    for (let count = 0; count < 300; count += 1) read();

    expect(readdirSync("/dev/fd").length - before).toBeLessThan(100);
  });
});

describe("proofOf", () => {
  it("is the HMAC-SHA256 of the text under the key bytes, in hex", () => {
    const nonce = "0a".repeat(16);
    const text = `moku-editor/link-key/v1\nphone\n${KEY_ID}\n${nonce}\n192.168.1.5:47600`;

    expect(proofOf(Buffer.from(KEY, "hex"), text)).toBe(
      macOf({ nonce, address: "192.168.1.5:47600" })
    );
  });
});
