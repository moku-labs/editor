/* eslint-disable unicorn/no-null -- null is "not measured" in the log lines and the summary */
/**
 * @file collector report — the first-launch trace of an agent build (engine F260, moku-labs/game#272):
 * the `boot:*` marks per launch, the `bundle {action:"file"}` and `{action:"load"}` events and the
 * per-texture `upload` events, summed and ranked for `perf summary`. Details are free records,
 * so every field is read defensively: a line without its key fields is left out.
 */
import type { PerfEventLine, PerfMarkLine } from "../../perf/protocol";
import type { BootFile, BootPhase, BootSummary, BootUpload } from "./types";

/** How many of the slowest files and uploads the summary names. */
export const BOOT_SLOWEST = 5;

/** The prefix of the engine's boot phase marks. */
const BOOT_PREFIX = "boot:";

/** The phase that starts a launch. */
const PAGE_PHASE = "page";

/** A detail of an event line. */
type Detail = PerfEventLine["detail"];

/**
 * A finite number of a detail, else null.
 *
 * @param value - The field.
 * @returns The number or null.
 * @example
 * ```ts
 * numberOrNull(31.5); // 31.5
 * ```
 */
function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * A string of a detail, else null.
 *
 * @param value - The field.
 * @returns The string or null.
 * @example
 * ```ts
 * stringOrNull("network"); // "network"
 * ```
 */
function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The boot phases per launch: every `boot:*` mark, in time order, as ms after its launch's
 * `boot:page`; a `boot:page` starts the next launch, and marks before any page start one at the
 * first of them.
 *
 * @param marks - The log's marks, in time order.
 * @returns One entry per launch.
 * @example
 * ```ts
 * launchesOf([pageMark(1000), mark("boot:engine-start", 1180)]); // [{ phases: [{ phase: "page", ms: 0 }, { phase: "engine-start", ms: 180 }] }]
 * ```
 */
function launchesOf(marks: readonly PerfMarkLine[]): BootSummary["launches"] {
  const launches: { start: number; phases: BootPhase[] }[] = [];
  for (const mark of marks) {
    if (!mark.label.startsWith(BOOT_PREFIX)) continue;

    const phase = mark.label.slice(BOOT_PREFIX.length);
    const current = launches.at(-1);
    const launch =
      phase === PAGE_PHASE || current === undefined ? { start: mark.t, phases: [] } : current;
    if (launch !== current) launches.push(launch);
    launch.phases.push({ phase, ms: mark.t - launch.start });
  }
  return launches.map(launch => ({ phases: launch.phases }));
}

/**
 * A fetched file of a `bundle {action:"file"}` detail; undefined without a key or a fetch time.
 *
 * @param detail - The detail.
 * @returns The file, or undefined.
 * @example
 * ```ts
 * fileOf({ action: "file", key: "ui.panel", kind: "image", bytes: 48213, fetchMs: 31.5, decodeMs: 9.25, source: "network", boot: true })?.key; // "ui.panel"
 * ```
 */
function fileOf(detail: Detail): BootFile | undefined {
  const key = stringOrNull(detail.key);
  const fetchMs = numberOrNull(detail.fetchMs);
  if (detail.action !== "file" || key === null || fetchMs === null) return undefined;

  return {
    key,
    bundle: stringOrNull(detail.bundle),
    kind: stringOrNull(detail.kind) ?? "",
    bytes: numberOrNull(detail.bytes),
    fetchMs,
    decodeMs: numberOrNull(detail.decodeMs),
    source: stringOrNull(detail.source),
    boot: detail.boot === true
  };
}

/**
 * A texture upload of an `upload` detail; undefined for the per-frame line (no key) and `{lost}`.
 *
 * @param detail - The detail.
 * @returns The upload, or undefined.
 * @example
 * ```ts
 * uploadOf({ frame: 4, mb: 3 }); // undefined: the per-frame line
 * ```
 */
function uploadOf(detail: Detail): BootUpload | undefined {
  const key = stringOrNull(detail.key);
  const mb = numberOrNull(detail.mb);
  const ms = numberOrNull(detail.ms);
  if (key === null || mb === null || ms === null) return undefined;

  return {
    key,
    mb,
    ms,
    width: numberOrNull(detail.width),
    height: numberOrNull(detail.height),
    format: stringOrNull(detail.format),
    boot: detail.boot === true
  };
}

/**
 * The total time of a file: fetch plus decode.
 *
 * @param file - The file.
 * @returns ms.
 */
function fileMs(file: BootFile): number {
  return file.fetchMs + (file.decodeMs ?? 0);
}

/**
 * The sum of a field over a list.
 *
 * @param items - The list.
 * @param value - The field of one item (null counts 0).
 * @returns The sum.
 */
function sumOf<Item>(items: readonly Item[], value: (item: Item) => number | null): number {
  return items.reduce((sum, item) => sum + (value(item) ?? 0), 0);
}

/**
 * The bundle files of the trace: counts, bytes, fetch time and the slowest, fetch and decode
 * together.
 *
 * @param events - The `bundle` events.
 * @returns The files block.
 */
function filesOf(events: readonly PerfEventLine[]): BootSummary["files"] {
  const files = events.flatMap(event => fileOf(event.detail) ?? []);
  return {
    count: files.length,
    atBoot: files.filter(file => file.boot).length,
    cached: files.filter(file => file.source === "cache").length,
    bytes: sumOf(files, file => file.bytes),
    fetchMs: sumOf(files, file => file.fetchMs),
    slowest: files.toSorted((one, other) => fileMs(other) - fileMs(one)).slice(0, BOOT_SLOWEST)
  };
}

/**
 * The bundle loads that carry their totals (`{action:"load", bundle, files, bytes, ms}`), slowest
 * first.
 *
 * @param events - The `bundle` events.
 * @returns The loads.
 */
function loadsOf(events: readonly PerfEventLine[]): BootSummary["loads"] {
  return events
    .flatMap(({ detail }) => {
      const bundle = stringOrNull(detail.bundle);
      const ms = numberOrNull(detail.ms);
      if (detail.action !== "load" || bundle === null || ms === null) return [];
      return [{ bundle, files: numberOrNull(detail.files), bytes: numberOrNull(detail.bytes), ms }];
    })
    .toSorted((one, other) => other.ms - one.ms);
}

/**
 * The texture uploads of the trace: counts, MB, ms, the ones the engine's ring lost and the
 * slowest.
 *
 * @param events - The `upload` events.
 * @returns The uploads block.
 */
function uploadsOf(events: readonly PerfEventLine[]): BootSummary["uploads"] {
  const uploads = events.flatMap(event => uploadOf(event.detail) ?? []);
  return {
    count: uploads.length,
    atBoot: uploads.filter(upload => upload.boot).length,
    mb: sumOf(uploads, upload => upload.mb),
    ms: sumOf(uploads, upload => upload.ms),
    lost: sumOf(events, event => numberOrNull(event.detail.lost)),
    slowest: uploads.toSorted((one, other) => other.ms - one.ms).slice(0, BOOT_SLOWEST)
  };
}

/**
 * The first-launch trace of a log: the boot phases per launch, the files, the loads and the
 * uploads. Empty lists and zero totals for a log without it.
 *
 * @param marks - The log's marks, in time order.
 * @param assets - The log's `bundle` and `upload` events.
 * @returns The boot summary.
 * @example
 * ```ts
 * bootOf(marks, assets).uploads.slowest[0]?.key; // "garden.bg"
 * ```
 */
export function bootOf(
  marks: readonly PerfMarkLine[],
  assets: readonly PerfEventLine[]
): BootSummary {
  const bundles = assets.filter(event => event.name === "bundle");
  return {
    launches: launchesOf(marks),
    files: filesOf(bundles),
    loads: loadsOf(bundles),
    uploads: uploadsOf(assets.filter(event => event.name === "upload"))
  };
}
