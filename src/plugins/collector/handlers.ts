/**
 * @file collector plugin — the hooks: the one `hub:device` handler, `connect:telemetry` and
 * `connect:device`. Nothing is handled after onStop.
 *
 * - Device mode listening starts the adb loop; its stop makes every log done.
 * - A batch of lines goes synchronously into its log's queue: one file per device log, found or
 *   created.
 * - A new log makes the device's other logs away. A device that leaves makes its logs away; a
 *   reconnect makes its newest one live and appends to the same file.
 * - At most MAX_NEW_LOGS new logs per connection (the lines of one more are refused), and the newest
 *   MAX_KEPT_LOGS logs in memory.
 * - A wired device's telemetry tick is one `telemetry` line in its live log while it records.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path/posix";
import type { DeviceTelemetry } from "../connect/protocol";
import { filesPlugin } from "../files";
import { normalizeModel } from "../hub/protocol";
import type { DeviceLines, HubDeviceEvent, LinkedDevice } from "../hub/types";
import type { PerfHeaderLine, PerfLogLine } from "../perf/protocol";
import { chooseDevice, startAdbLoop, stopAdbLoop } from "./adb/loop";
import { fileNameOf } from "./session/name";
import { telemetryLineOf, telemetryLogOf } from "./session/telemetry";
import { closeFile, closeLog, emitQueued, enqueue, writeLines } from "./session/writer";
import { createLogSession } from "./state";
import type { CollectorCtx, CollectorHooks, DeviceLink, LogSession } from "./types";

/** The most new logs a device may start in one connection. */
export const MAX_NEW_LOGS = 32;

/** The most logs kept in memory; the files of older ones stay on disk. */
export const MAX_KEPT_LOGS = 256;

/** The least time between two `collector:log-cap` warnings of one connection, ms. */
const CAP_WARN_MS = 30_000;

/**
 * Whether a line is a header.
 *
 * @param item - A line of a batch.
 * @returns Whether its kind is header.
 */
function isHeader(item: PerfLogLine): item is PerfHeaderLine {
  return item.kind === "header";
}

/**
 * The absolute out folder: `out` against the files root, resolved on the first log.
 *
 * @param ctx - Domain context of the collector.
 * @returns The folder.
 */
function outDirOf(ctx: CollectorCtx): string {
  ctx.state.outDir ??= resolve(ctx.require(filesPlugin).root(), ctx.config.out);
  return ctx.state.outDir;
}

/**
 * The logs of a device.
 *
 * @param ctx - Domain context of the collector.
 * @param id - The device id.
 * @returns Its sessions.
 */
function sessionsOfDevice(ctx: CollectorCtx, id: string): LogSession[] {
  return [...ctx.state.sessions.values()].filter(session => session.device.id === id);
}

/**
 * What a device did in its connection, created on first use.
 *
 * @param ctx - Domain context of the collector.
 * @param id - The device id.
 * @returns The connection's counts.
 */
function linkOf(ctx: CollectorCtx, id: string): DeviceLink {
  const { links } = ctx.state;
  const known = links.get(id);
  if (known !== undefined) return known;

  const link: DeviceLink = { started: 0, refused: 0, warnedAt: undefined };
  links.set(id, link);
  return link;
}

/**
 * A device started another log: this one gives way. It is away without an event (the phone did not
 * leave) and its file closes. A late line would make it live again, but a phone ships its logs in
 * order (the recorder's outbox), so none is expected.
 *
 * @param session - The log.
 */
function supersede(session: LogSession): void {
  if (session.state === "live") session.state = "away";
  clearTimeout(session.emitTimer);
  session.emitTimer = undefined;
  void closeFile(session);
}

/**
 * Drops the oldest logs beyond MAX_KEPT_LOGS from memory, each announced done after its pending
 * steps. A log that is live
 * or still has a file open or writes pending stays.
 *
 * @param ctx - Domain context of the collector.
 */
function forgetOldest(ctx: CollectorCtx): void {
  const { sessions } = ctx.state;
  for (const [key, session] of sessions) {
    if (sessions.size <= MAX_KEPT_LOGS) return;

    const isBusy = session.handle !== undefined || session.queued > 0;
    if (session.state === "live" || isBusy) continue;

    sessions.delete(key);
    if (session.state === "done") continue;
    session.state = "done";
    void closeLog(ctx, session);
  }
}

/**
 * The file of a new log under the out folder: named by the minute and the model, never a name
 * taken on disk or by another session.
 *
 * @param ctx - Domain context of the collector.
 * @param model - The log's normalized model.
 * @returns The absolute file path.
 */
function uniqueLogFile(ctx: CollectorCtx, model: string): string {
  const outDir = outDirOf(ctx);
  const files = new Set([...ctx.state.sessions.values()].map(session => session.file));
  const taken = (name: string): boolean =>
    files.has(join(outDir, name)) || existsSync(join(outDir, name));
  return join(outDir, fileNameOf(new Date(), model, taken));
}

/**
 * The log session of a batch, created on its first batch: the model from the batch's first header,
 * else the device's, else "device"; the file named by the minute and the model, never a name
 * taken on disk or by another session. The device's other logs give way to a new one. A device
 * that started MAX_NEW_LOGS logs in this connection gets no new one.
 *
 * @param ctx - Domain context of the collector.
 * @param device - The device.
 * @param batch - The batch.
 * @returns The session, or undefined when the device is at the cap.
 */
function sessionOf(
  ctx: CollectorCtx,
  device: LinkedDevice,
  batch: DeviceLines
): LogSession | undefined {
  const { sessions } = ctx.state;
  const known = sessions.get(`${device.id}/${batch.log}`);
  if (known !== undefined) return known;

  const link = linkOf(ctx, device.id);
  if (link.started >= MAX_NEW_LOGS) return undefined;
  link.started += 1;

  const header = batch.items.find(item => isHeader(item));
  const model = normalizeModel(header?.device?.model) ?? device.model ?? "device";
  const file = uniqueLogFile(ctx, model);

  for (const other of sessionsOfDevice(ctx, device.id)) supersede(other);

  const session = createLogSession({ device, log: batch.log, file, model });
  sessions.set(session.key, session);
  forgetOldest(ctx);
  return session;
}

/**
 * Refuses the batch of a log over the connection's cap: its lines are counted, and the count is
 * warned at most once in CAP_WARN_MS.
 *
 * @param ctx - Domain context of the collector.
 * @param device - The device.
 * @param batch - The refused batch.
 */
function refuse(ctx: CollectorCtx, device: LinkedDevice, batch: DeviceLines): void {
  const link = linkOf(ctx, device.id);
  link.refused += batch.items.length + batch.gap + batch.rejected;
  const now = Date.now();
  const isWarned = link.warnedAt !== undefined && now - link.warnedAt < CAP_WARN_MS;
  if (isWarned) return;

  link.warnedAt = now;
  const { refused } = link;
  ctx.log.warn("collector:log-cap", {
    device: device.id,
    log: batch.log,
    cap: MAX_NEW_LOGS,
    refused
  });
}

/**
 * A device connected: the log it wrote last is live again (no file is opened yet) and emits, after
 * a close still pending on its queue (so a replaced connection reports away, then live). Its older
 * logs stay away until a line of theirs arrives: they are earlier launches, or rotated out.
 *
 * @param ctx - Domain context of the collector.
 * @param device - The device.
 */
function onConnected(ctx: CollectorCtx, device: LinkedDevice): void {
  ctx.state.devices.set(device.id, device);
  ctx.state.links.delete(device.id);

  const newest = sessionsOfDevice(ctx, device.id).toSorted((a, b) => b.lastBatch - a.lastBatch)[0];
  if (newest?.state !== "away") return;

  newest.state = "live";
  newest.device = device;
  void emitQueued(ctx, newest);
}

/**
 * A batch of a device's log, written synchronously (no await before the enqueue), so batches
 * emitted back to back land in arrival order.
 *
 * @param ctx - Domain context of the collector.
 * @param device - The device.
 * @param batch - The batch.
 */
function onLines(ctx: CollectorCtx, device: LinkedDevice, batch: DeviceLines): void {
  const session = sessionOf(ctx, device, batch);
  if (session === undefined) {
    refuse(ctx, device, batch);
    return;
  }

  session.device = device;
  session.state = "live";
  ctx.state.batches += 1;
  session.lastBatch = ctx.state.batches;
  void writeLines(ctx, session, batch);
}

/**
 * A device left: its live logs are away, their queues close the handles, then emit. The sessions
 * and their offsets stay: a reconnect appends to the same file.
 *
 * @param ctx - Domain context of the collector.
 * @param device - The device.
 */
function onClosed(ctx: CollectorCtx, device: LinkedDevice): void {
  ctx.state.devices.delete(device.id);
  ctx.state.links.delete(device.id);
  for (const session of sessionsOfDevice(ctx, device.id)) {
    if (session.state !== "live") continue;
    session.state = "away";
    session.device = device;
    void closeLog(ctx, session);
  }
}

/**
 * Device mode stopped: the adb loop stops (its reverse removed), every log is done, its queue closes the handle, then
 * emits.
 *
 * @param ctx - Domain context of the collector.
 */
function onStopped(ctx: CollectorCtx): void {
  void stopAdbLoop(ctx);
  ctx.state.devices.clear();
  ctx.state.links.clear();
  for (const session of ctx.state.sessions.values()) {
    if (session.state === "done") continue;
    session.state = "done";
    void closeLog(ctx, session);
  }
}

/**
 * Handles one `hub:device` event by kind; nothing after onStop.
 *
 * @param ctx - Domain context of the collector.
 * @param event - The event.
 */
export function onDevice(ctx: CollectorCtx, event: HubDeviceEvent): void {
  if (ctx.state.stopped) return;

  switch (event.kind) {
    case "listening": {
      startAdbLoop(ctx, event.listen.port);
      return;
    }
    case "connected": {
      onConnected(ctx, event.device);
      return;
    }
    case "lines": {
      onLines(ctx, event.device, event.lines);
      return;
    }
    case "closed": {
      onClosed(ctx, event.device);
      return;
    }
    default: {
      onStopped(ctx);
    }
  }
}

/**
 * A wired telemetry record of a device: one `telemetry` line through the queue of the device's
 * newest live log, synchronously like a batch, only while that log records. A device without a
 * live log (none, away, done, or after onStop) gets none and no file. The digest does not read it.
 *
 * @param ctx - Domain context of the collector.
 * @param record - connect's record of the tick.
 */
export function onTelemetry(ctx: CollectorCtx, record: DeviceTelemetry): void {
  const session = telemetryLogOf(ctx.state.sessions.values(), record.device);
  if (session === undefined || !session.recording) return;

  const line = telemetryLineOf(record, session, Date.now());
  void enqueue(ctx, session, `${JSON.stringify(line)}\n`, 1);
}

/**
 * collector's hooks factory (`hooks: createCollectorHooks`): the hub's per-plugin `hub:device` and
 * connect's per-plugin `connect:telemetry` and `connect:device` (the phone chosen in the tools page).
 *
 * @param ctx - Domain context of the collector.
 * @returns The hooks.
 */
export function createCollectorHooks(ctx: CollectorCtx): CollectorHooks {
  return {
    "hub:device": event => {
      onDevice(ctx, event);
    },
    "connect:telemetry": record => {
      onTelemetry(ctx, record);
    },
    "connect:device": choice => {
      if (!ctx.state.stopped) void chooseDevice(ctx, choice.serial);
    }
  };
}
