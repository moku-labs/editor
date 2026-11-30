/* eslint-disable unicorn/no-null -- null is "not measured" in the log lines */
import { describe, expect, it } from "vitest";
import { parsePerfLog, summarize, summaryText } from "../../report";
import { eventLine, headerLine, jsonl, markLine, sampleLine } from "../helpers";

// ─────────────────────────────────────────────────────────────────────────────
// F260 (engine moku-labs/game#272): the first-launch trace of an agent build.
// Boot phases are auto `mark` lines `boot:*` with `t` = the phase's own time;
// every fetched file is a `bundle {action:"file"}` event, every bundle load a
// `bundle {action:"load"}` event with its totals, every texture upload an
// `upload {key, mb, ms, width, height, format, frame, boot}` event (`{lost}`
// when the engine's ring dropped some). `perf summary` shows the boot phases
// per launch, the slowest files and uploads, and the totals.
// ─────────────────────────────────────────────────────────────────────────────

/** Epoch ms of the first launch's page start. */
const LAUNCH = 1_791_986_000_000;

/** Epoch ms of a second launch in the same log. */
const RELAUNCH = LAUNCH + 60_000;

/**
 * The boot marks of one launch, each its own time after the page start.
 *
 * @param at - Epoch ms of `boot:page`.
 * @returns The mark lines.
 */
function bootMarks(at: number): object[] {
  return [
    markLine(at, "boot:page", true),
    markLine(at + 180, "boot:engine-start", true),
    markLine(at + 1240, "boot:assets-ready", true),
    markLine(at + 1610, "boot:first-scene-frame", true),
    markLine(at + 2050, "boot:first-input", true)
  ];
}

/**
 * A `bundle {action:"file"}` event.
 *
 * @param key - The asset key.
 * @param fetchMs - Fetch ms.
 * @param overrides - Detail fields to change.
 * @returns The event line.
 */
function fileLine(
  key: string,
  fetchMs: number,
  overrides: Record<string, string | number | boolean | null> = {}
) {
  return eventLine(LAUNCH + 500, "bundle", {
    bundle: "boot",
    action: "file",
    key,
    kind: "image",
    bytes: 1_048_576,
    fetchMs,
    decodeMs: 5,
    source: "network",
    startT: 400,
    boot: true,
    ...overrides
  });
}

/**
 * An `upload` event of one texture.
 *
 * @param key - The asset key.
 * @param ms - Upload ms.
 * @param overrides - Detail fields to change.
 * @returns The event line.
 */
function uploadLine(
  key: string,
  ms: number,
  overrides: Record<string, string | number | boolean | null> = {}
) {
  return eventLine(LAUNCH + 1500, "upload", {
    key,
    mb: 16,
    ms,
    width: 2048,
    height: 2048,
    format: "astc-4x4-unorm",
    frame: 3,
    boot: true,
    ...overrides
  });
}

/** A first-launch log: two launches' marks, files, a load, uploads and a lost count. */
const LINES = [
  headerLine(),
  ...bootMarks(LAUNCH),
  fileLine("garden.bg", 310),
  fileLine("ui.panel", 31, { source: "cache", bytes: 48_213 }),
  fileLine("ui.font", 12, { kind: "font", decodeMs: null, boot: false }),
  fileLine("https://game/assets.json", 20, {
    bundle: null,
    kind: "json",
    bytes: null,
    decodeMs: null
  }),
  eventLine(LAUNCH + 1240, "bundle", {
    bundle: "boot",
    action: "load",
    tier: "boot",
    mb: 18,
    reason: "request",
    files: 3,
    bytes: 2_145_365,
    ms: 1100,
    startT: 140
  }),
  uploadLine("garden.bg", 48),
  uploadLine("ui.panel", 2.5, { mb: 1, width: 512, height: 256, format: "rgba8unorm" }),
  uploadLine("text", 0.5, { mb: 0.25, boot: false }),
  eventLine(LAUNCH + 1600, "upload", { lost: 8 }),
  // The old per-frame upload line stays and is not one texture.
  eventLine(LAUNCH + 1600, "upload", { frame: 4, mb: 3 }),
  sampleLine(LAUNCH + 3000),
  ...bootMarks(RELAUNCH).slice(0, 3)
];

/**
 * The summary of the first-launch log.
 *
 * @returns The summary.
 */
function bootSummary() {
  return summarize(parsePerfLog(jsonl(LINES)));
}

describe("perf summary — the first-launch trace (F260)", () => {
  it("reads the boot phases per launch, each from its launch's page start", () => {
    expect(bootSummary().boot.launches).toEqual([
      {
        phases: [
          { phase: "page", ms: 0 },
          { phase: "engine-start", ms: 180 },
          { phase: "assets-ready", ms: 1240 },
          { phase: "first-scene-frame", ms: 1610 },
          { phase: "first-input", ms: 2050 }
        ]
      },
      {
        phases: [
          { phase: "page", ms: 0 },
          { phase: "engine-start", ms: 180 },
          { phase: "assets-ready", ms: 1240 }
        ]
      }
    ]);
  });

  it("totals the files and names the slowest, fetch and decode together", () => {
    const { files } = bootSummary().boot;

    expect(files).toMatchObject({ count: 4, atBoot: 3, cached: 1 });
    expect(files.bytes).toBe(1_048_576 * 2 + 48_213);
    expect(files.slowest.map(file => file.key)).toEqual([
      "garden.bg",
      "ui.panel",
      "https://game/assets.json",
      "ui.font"
    ]);
    expect(files.slowest[0]).toMatchObject({ fetchMs: 310, decodeMs: 5, source: "network" });
  });

  it("lists each bundle load with its files, bytes and time", () => {
    expect(bootSummary().boot.loads).toEqual([
      { bundle: "boot", files: 3, bytes: 2_145_365, ms: 1100 }
    ]);
  });

  it("totals the texture uploads, names the slowest and counts the ones the engine lost", () => {
    const { uploads } = bootSummary().boot;

    expect(uploads).toMatchObject({ count: 3, atBoot: 2, mb: 17.25, ms: 51, lost: 8 });
    expect(uploads.slowest[0]).toEqual({
      key: "garden.bg",
      mb: 16,
      ms: 48,
      width: 2048,
      height: 2048,
      format: "astc-4x4-unorm",
      boot: true
    });
  });

  it("prints the boot block: phases per launch, files, loads and uploads", () => {
    const text = summaryText(bootSummary());

    expect(text).toContain(
      "Boot 1: page 0 · engine-start 180 ms · assets-ready 1 240 ms · first-scene-frame 1 610 ms · first-input 2 050 ms"
    );
    expect(text).toContain("Boot 2: page 0 · engine-start 180 ms · assets-ready 1 240 ms");
    expect(text).toContain("Files: 4 (3 at boot, 1 from cache) · 2.0 MB · fetch 373 ms");
    expect(text).toContain("  garden.bg 310 + 5 ms · 1.0 MB · network");
    expect(text).toContain("Loads: boot 1 100 ms (3 files, 2.0 MB)");
    expect(text).toContain("Uploads: 3 (2 at boot) · 17.3 MB · 51 ms · 8 lost");
    expect(text).toContain("  garden.bg 48 ms · 16.0 MB · 2048×2048 astc-4x4-unorm");
  });

  it("prints no boot block for a log without the trace", () => {
    const text = summaryText(summarize(parsePerfLog(jsonl([headerLine(), sampleLine(1000)]))));

    expect(text.some(line => /^(Boot|Files|Loads|Uploads)/.test(line))).toBe(false);
  });
});
