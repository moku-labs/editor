/* eslint-disable unicorn/no-null -- null is "not measured" in the log lines and summaries */
import { existsSync } from "node:fs";
import { join } from "node:path/posix";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAdb } from "../../adb/run";
import { createCollectorApi } from "../../api";
import { createCollectorHooks } from "../../handlers";
import { stopCollector } from "../../lifecycle";
import type { CollectorHooks } from "../../types";
import type { TestCtx } from "../helpers";
import {
  createCtx,
  deviceOf,
  fileLines,
  headerLine,
  linesEvent,
  removeDir,
  sampleLine,
  tempDir
} from "../helpers";

vi.mock("../../adb/run", () => ({
  runAdb: vi.fn(async () => ({ code: 0, text: "List of devices attached\n", missing: false }))
}));

// ─────────────────────────────────────────────────────────────────────────────
// The hub:device handler with a mock ctx: idle until listening, one file per
// device log, away and back to the same file, done on stopped, the throttled
// collector:session, nothing after stop.
// ─────────────────────────────────────────────────────────────────────────────

let root: string;
let ctx: TestCtx;
let hooks: CollectorHooks;

/**
 * Lets every log queue finish.
 */
async function drain(): Promise<void> {
  await Promise.all([...ctx.state.sessions.values()].map(session => session.queue));
}

/**
 * The collector:session payloads emitted so far.
 *
 * @returns The payloads.
 */
function emitted() {
  return ctx.emit.mock.calls.map(([, payload]) => payload);
}

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"]
  });
  vi.setSystemTime(new Date(2026, 9, 14, 15, 32));
  vi.mocked(runAdb).mockClear();
  root = await tempDir();
  ctx = createCtx(root, { device: "R5" });
  hooks = createCollectorHooks(ctx);
});

afterEach(async () => {
  await stopCollector(ctx);
  vi.useRealTimers();
  await removeDir(root);
});

describe("hub:device", () => {
  it("runs nothing (no timer, no process, no file) before listening, then starts the adb loop", async () => {
    createCollectorApi(ctx).sessions();

    expect(vi.getTimerCount()).toBe(0);
    expect(runAdb).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".moku"))).toBe(false);

    hooks["hub:device"]({
      kind: "listening",
      listen: { port: 47_600, adb: "127.0.0.1:47600", lan: null }
    });

    expect(vi.getTimerCount()).toBe(2);
    expect(ctx.state.adb?.port).toBe(47_600);
    expect(runAdb).toHaveBeenCalledWith("adb", ["devices"], 5000);
  });

  it("opens one file per device log, named from the header's model, under out", async () => {
    const device = deviceOf({ model: null });
    hooks["hub:device"](linesEvent(device, [headerLine(0), sampleLine(1000)]));
    hooks["hub:device"](linesEvent(device, [sampleLine(2000)], { from: 2 }));
    hooks["hub:device"](linesEvent(device, [sampleLine(3000)], { log: "perf-2.jsonl" }));
    await drain();

    const files = [...ctx.state.sessions.values()].map(session => session.file);
    expect(files).toEqual([
      join(root, ".moku/perf/perf-20261014-1532-sm-a266b.jsonl"),
      join(root, ".moku/perf/perf-20261014-1532-device.jsonl")
    ]);
    const written = await fileLines(files[0] ?? "");
    expect(written.map(line => line.t)).toEqual([0, 1000, 2000]);
  });

  it("marks a log away when its device leaves and appends to the same file when it comes back (bug: a Wi-Fi drop splitting a recording)", async () => {
    const device = deviceOf();
    hooks["hub:device"]({ kind: "connected", device });
    hooks["hub:device"](linesEvent(device, [headerLine(0), sampleLine(1000)]));
    await drain();
    hooks["hub:device"]({ kind: "closed", device: { ...device, online: false }, reason: "lost" });
    await drain();

    const [session] = ctx.state.sessions.values();
    expect(session?.state).toBe("away");
    expect(session?.handle).toBeUndefined();
    expect(emitted().at(-1)).toMatchObject({ state: "away", lines: 2 });

    hooks["hub:device"]({ kind: "connected", device });
    expect(session?.state).toBe("live");
    hooks["hub:device"](linesEvent(device, [sampleLine(2000)], { from: 2 }));
    await drain();

    expect(ctx.state.sessions.size).toBe(1);
    const written = await fileLines(session?.file ?? "");
    expect(written.map(line => line.t)).toEqual([0, 1000, 2000]);
  });

  it("marks every log done and stops the adb loop on stopped", async () => {
    const device = deviceOf();
    hooks["hub:device"]({
      kind: "listening",
      listen: { port: 47_600, adb: "127.0.0.1:47600", lan: null }
    });
    hooks["hub:device"](linesEvent(device, [sampleLine(1000)]));
    hooks["hub:device"]({ kind: "stopped" });
    await drain();

    expect(ctx.state.adb).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(
      createCollectorApi(ctx)
        .sessions()
        .map(session => session.state)
    ).toEqual(["done"]);
    expect(emitted().at(-1)).toMatchObject({ state: "done" });
  });

  it("emits collector:session at once on the first batch, then at most once a second with the newest counts", async () => {
    const device = deviceOf();
    hooks["hub:device"](linesEvent(device, [headerLine(0), sampleLine(1000)]));
    await drain();
    expect(emitted()).toHaveLength(1);
    expect(emitted()[0]).toMatchObject({ device, state: "live", lines: 2, lost: 0 });
    expect(emitted()[0]?.last).toMatchObject({ t: 1000, path: "garden/boss", fps: 118 });

    await vi.advanceTimersByTimeAsync(300);
    hooks["hub:device"](linesEvent(device, [sampleLine(2000)], { from: 2 }));
    await drain();
    await vi.advanceTimersByTimeAsync(300);
    hooks["hub:device"](linesEvent(device, [sampleLine(3000)], { from: 3, gap: 1 }));
    await drain();
    expect(emitted()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(400);
    expect(emitted()).toHaveLength(2);
    expect(emitted()[1]).toMatchObject({ lines: 5, lost: 1 });
    expect(emitted()[1]?.last).toMatchObject({ t: 3000 });
  });

  it("writes and emits nothing for a hub:device after stop", async () => {
    await stopCollector(ctx);

    hooks["hub:device"](linesEvent(deviceOf(), [sampleLine(1000)]));
    hooks["hub:device"]({
      kind: "listening",
      listen: { port: 47_600, adb: "127.0.0.1:47600", lan: null }
    });

    expect(ctx.state.sessions.size).toBe(0);
    expect(ctx.state.adb).toBeUndefined();
    expect(ctx.emit).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".moku"))).toBe(false);
  });
});

describe("hub:device — limits and order", () => {
  it("closes the file of a device's other logs when it starts a new one, and reopens it on its next line (bug: a phone holding open files)", async () => {
    const device = deviceOf();
    hooks["hub:device"](linesEvent(device, [sampleLine(1000)]));
    await drain();
    hooks["hub:device"](linesEvent(device, [sampleLine(2000)], { log: "perf-2.jsonl" }));
    await drain();

    const [first, second] = ctx.state.sessions.values();
    expect(first?.handle).toBeUndefined();
    expect(second?.handle).toBeDefined();

    hooks["hub:device"](linesEvent(device, [sampleLine(3000)], { from: 1 }));
    await drain();
    expect(first?.handle).toBeDefined();
    const written = await fileLines(first?.file ?? "");
    expect(written.map(line => line.t)).toEqual([1000, 3000]);
  });

  it("refuses the 33rd new log of one connection, counts its lines and warns at most once in 30 s (bug: a phone creating files without end)", async () => {
    const device = deviceOf();
    const refusedBatch = (from: number) =>
      hooks["hub:device"](linesEvent(device, [sampleLine(100)], { log: "log-32.jsonl", from }));
    const warned = () =>
      ctx.log.warn.mock.calls
        .filter(([event]) => event === "collector:log-cap")
        .map(call => call[1]);
    for (let index = 0; index < 32; index += 1) {
      hooks["hub:device"](linesEvent(device, [sampleLine(index)], { log: `log-${index}.jsonl` }));
    }
    const cap = { device: device.id, log: "log-32.jsonl", cap: 32 };

    refusedBatch(0);
    vi.advanceTimersByTime(29_999);
    refusedBatch(1);
    expect(warned()).toEqual([{ ...cap, refused: 1 }]);
    vi.advanceTimersByTime(1);
    refusedBatch(2);
    await drain();

    expect(warned()).toEqual([
      { ...cap, refused: 1 },
      { ...cap, refused: 3 }
    ]);
    expect(ctx.state.sessions.size).toBe(32);
  });

  it("goes on with a log it already has when the connection is at the cap", async () => {
    const device = deviceOf();
    for (let index = 0; index < 33; index += 1) {
      hooks["hub:device"](linesEvent(device, [sampleLine(index)], { log: `log-${index}.jsonl` }));
    }
    hooks["hub:device"](linesEvent(device, [sampleLine(50)], { log: "log-31.jsonl", from: 1 }));
    await drain();

    expect([...ctx.state.sessions.values()].at(-1)?.lines).toBe(2);
  });

  it("emits away then live when the device's connection is replaced by a new one", async () => {
    const device = deviceOf();
    hooks["hub:device"]({ kind: "connected", device });
    hooks["hub:device"](linesEvent(device, [sampleLine(1000)]));
    await drain();
    hooks["hub:device"]({
      kind: "closed",
      device: { ...device, online: false },
      reason: "replaced"
    });
    hooks["hub:device"]({ kind: "connected", device });
    await drain();

    expect(emitted().map(event => event.state)).toEqual(["live", "away", "live"]);
  });
});

describe("hub:device — settled", () => {
  it("has emitted every log's done with its final counts once settled resolves after stopped", async () => {
    const device = deviceOf();
    hooks["hub:device"](linesEvent(device, [headerLine(0), sampleLine(1000)]));
    hooks["hub:device"]({ kind: "stopped" });

    await createCollectorApi(ctx).settled();

    expect(emitted().at(-1)).toMatchObject({ state: "done", lines: 2 });
  });
});

/**
 * One cold launch of a phone: it connects, records one log of two lines and is cut off.
 *
 * @param device - The device.
 * @param launch - The launch number.
 */
async function coldLaunch(device: ReturnType<typeof deviceOf>, launch: number): Promise<void> {
  hooks["hub:device"]({ kind: "connected", device });
  hooks["hub:device"](
    linesEvent(device, [headerLine(0), sampleLine(1000)], { log: `launch-${launch}.jsonl` })
  );
  await drain();
  hooks["hub:device"]({ kind: "closed", device: { ...device, online: false }, reason: "lost" });
  await drain();
}

describe("hub:device — many cold launches (F280)", () => {
  it.each([
    ["of one phone", () => deviceOf()],
    [
      "each with a save import (a new device id)",
      (launch: number) => deviceOf({ id: `d-${launch}` })
    ]
  ])("takes 50 launches %s, every log whole in its own file", async (_, phoneOf) => {
    for (let launch = 0; launch < 50; launch += 1) await coldLaunch(phoneOf(launch), launch);

    const all = [...ctx.state.sessions.values()];
    expect(new Set(all.map(session => session.file)).size).toBe(50);
    for (const session of all) expect(await fileLines(session.file)).toHaveLength(2);
    expect(ctx.log.warn).not.toHaveBeenCalled();
    expect(ctx.state.links.size).toBe(0);
  });

  it("keeps only the running launch's log live: one mark, one log, no word that the phone left", async () => {
    const device = deviceOf();
    await coldLaunch(device, 0);
    await coldLaunch(device, 1);
    hooks["hub:device"]({ kind: "connected", device });
    expect([...ctx.state.sessions.values()].map(session => session.state)).toEqual([
      "away",
      "live"
    ]);
    ctx.emit.mockClear();

    hooks["hub:device"](linesEvent(device, [sampleLine(1000)], { log: "launch-2.jsonl" }));
    await vi.advanceTimersByTimeAsync(2000);
    await drain();

    expect([...ctx.state.sessions.values()].map(session => session.state)).toEqual([
      "away",
      "away",
      "live"
    ]);
    expect(await createCollectorApi(ctx).mark("boss")).toBe(1);
    expect(emitted().map(event => event.state)).not.toContain("away");
  });

  it("keeps a log with a pending write in memory, and reports one that leaves only after its last step", async () => {
    const phones = Array.from({ length: 258 }, (_, index) => deviceOf({ id: `d-${index}` }));
    for (const device of phones.slice(0, 256)) {
      hooks["hub:device"](linesEvent(device, [sampleLine(1000)]));
    }
    await drain();
    const [pending, second] = ctx.state.sessions.values();
    for (const device of phones.slice(0, 2)) {
      hooks["hub:device"]({ kind: "closed", device, reason: "lost" });
    }
    await drain();
    if (pending !== undefined) pending.queued = 1;
    hooks["hub:device"]({ kind: "connected", device: deviceOf({ id: "d-1" }) });
    hooks["hub:device"]({ kind: "closed", device: deviceOf({ id: "d-1" }), reason: "lost" });
    ctx.emit.mockClear();

    for (const device of phones.slice(256)) {
      hooks["hub:device"](linesEvent(device, [sampleLine(1000)]));
    }
    await second?.queue;

    expect(ctx.state.sessions.has(pending?.key ?? "")).toBe(true);
    const states = emitted().filter(event => event.file === second?.file);
    expect(states.map(event => event.state)).toEqual(["live", "away", "done"]);
    if (pending !== undefined) pending.queued = 0;
  });

  it("still reports a late line of a log that gave way while its emit was pending", async () => {
    const device = deviceOf();
    hooks["hub:device"](linesEvent(device, [sampleLine(1000)]));
    await drain();
    hooks["hub:device"](linesEvent(device, [sampleLine(2000)], { from: 1 }));
    await drain();
    hooks["hub:device"](linesEvent(device, [sampleLine(1000)], { log: "perf-2.jsonl" }));

    hooks["hub:device"](linesEvent(device, [sampleLine(3000)], { from: 2 }));
    await drain();
    await vi.advanceTimersByTimeAsync(1000);

    const [first] = ctx.state.sessions.values();
    expect(emitted().some(event => event.file === first?.file && event.lines === 3)).toBe(true);
  });

  it("keeps the newest 256 logs in memory: an older one is announced done, its file stays", async () => {
    const device = deviceOf();
    for (let launch = 0; launch < 300; launch += 1) await coldLaunch(device, launch);

    const kept = [...ctx.state.sessions.values()];
    expect(kept).toHaveLength(256);
    expect(kept.at(-1)?.log).toBe("launch-299.jsonl");
    const done = emitted().filter(event => event.state === "done");
    expect(done).toHaveLength(44);
    expect(await fileLines(done[0]?.file ?? "")).toHaveLength(2);
  });
});
