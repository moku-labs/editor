import { mkdirSync, rmSync } from "node:fs";
import os, { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeviceHarness } from "../helpers";
import { keyDirectory, LIFE_MS, pairWithKey, writeKey } from "../link-key-helpers";

// ─────────────────────────────────────────────────────────────────────────────
// The contract path with the engine: ~/.moku/link-keys, when config.linkKeys is
// unset. The home directory is a temp folder here, never the real one.
// ─────────────────────────────────────────────────────────────────────────────

const home = vi.hoisted(() => ({ directory: "/nonexistent" }));

vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  const replaced = { ...actual, homedir: () => home.directory };
  return { ...replaced, default: replaced };
});

beforeEach(() => {
  home.directory = keyDirectory();
});

afterEach(() => {
  rmSync(home.directory, { recursive: true, force: true });
});

describe("config.linkKeys unset", () => {
  it("reads ~/.moku/link-keys, with the home directory of the lookup", async () => {
    expect(homedir()).toBe(home.directory);
    expect(os.homedir()).toBe(home.directory);
    expect(home.directory.startsWith(tmpdir())).toBe(true);
    const harness = await createDeviceHarness({ deviceLan: true, lanAddress: "::1" });
    const keys = path.join(home.directory, ".moku", "link-keys");
    mkdirSync(keys, { recursive: true, mode: 0o700 });
    writeKey(keys, Date.now() + LIFE_MS);
    const socket = harness.device({ link: "lan", address: "::1" });

    harness.send(socket, pairWithKey());

    expect(socket.notes("editor", "challenge")).toHaveLength(1);
    harness.close(socket);
  });
});
