/**
 * @file hub plugin — the paired devices of a device-mode run: their ids, the frozen copies the hub
 * reports (`LinkedDevice`, never the token) and the per-plugin event `hub:device`, which goes out
 * through `emitLogged` (a failing hook is logged `hub:emit-failed`, never thrown into a socket
 * handler).
 */
import { randomBytes } from "node:crypto";
import { emitLogged } from "../routing/sessions";
import type { DeviceRecord, HubCtx, HubDeviceEvent, HubState, LinkedDevice } from "../types";

/**
 * The most paired devices of one device-mode run.
 */
export const MAX_DEVICES = 16;

/**
 * Four random hex digits.
 *
 * @returns e.g. "7f3a".
 * @example
 * ```ts
 * randomHex(); // "7f3a"
 * ```
 */
function randomHex(): string {
  return randomBytes(2).toString("hex");
}

/**
 * A free device id: `d-` and four hex digits, drawn again on collision (like session ids).
 *
 * @param taken - The ids in use.
 * @param nextHex - The hex source (random by default).
 * @returns The id.
 */
export function deviceIdFrom(
  taken: Pick<ReadonlyMap<string, unknown>, "has">,
  nextHex: () => string = randomHex
): string {
  let id = `d-${nextHex()}`;
  while (taken.has(id)) id = `d-${nextHex()}`;

  return id;
}

/**
 * Marks a record as the newest linked: the records iterate by their last link, oldest first.
 *
 * @param state - Hub state.
 * @param record - The record, new or linking again.
 */
export function touchRecord(state: HubState, record: DeviceRecord): void {
  state.devices.delete(record.id);
  state.devices.set(record.id, record);
}

/**
 * The record a new phone may take the slot of when all MAX_DEVICES are taken: never a connected one;
 * a phone by wire first (it pairs again without a question), then a LAN phone; the one that linked
 * longest ago.
 *
 * @param state - Hub state.
 * @returns The record, or undefined when every phone is connected.
 */
function leastMissed(state: HubState): DeviceRecord | undefined {
  const away = [...state.devices.values()].filter(record => record.conn === undefined);

  return away.find(record => record.link === "adb") ?? away[0];
}

/**
 * True when a new phone would find a slot: a free one, or one of a phone that is away.
 *
 * @param state - Hub state.
 * @returns Whether `makeRoom` would succeed.
 */
export function hasRoom(state: HubState): boolean {
  return state.devices.size < MAX_DEVICES || leastMissed(state) !== undefined;
}

/**
 * Makes room for a new record. When all slots are taken, a phone that is away is forgotten: its
 * token is stale from then on (4401 `unpaired`, it pairs again). Called only for a confirmed phone.
 *
 * @param ctx - Domain context of the hub.
 * @returns Whether a slot is free now.
 */
export function makeRoom(ctx: HubCtx): boolean {
  const { state } = ctx;
  if (state.devices.size < MAX_DEVICES) return true;

  const record = leastMissed(state);
  if (record === undefined) return false;

  state.devices.delete(record.id);
  state.forgotten.add(record.id);
  ctx.log.debug("hub:device-forgotten", { id: record.id, model: record.model, link: record.link });
  return true;
}

/**
 * The frozen report of a device record: its SessionDevice fields (the app id only when the phone
 * named one) with the device listener's port, when it paired, whether a connection is open now (a
 * `closed` event passes `false`) and the last ping round trip. Never the token or the log indices.
 *
 * @param state - Hub state.
 * @param record - The device record.
 * @param online - Whether a connection is open; by default whether the record has one.
 * @returns A fresh frozen LinkedDevice.
 */
export function linkedDevice(
  state: HubState,
  record: DeviceRecord,
  online = record.conn !== undefined
): LinkedDevice {
  const { id, model, link, address, engine, build, appId, pairedAt, latencyMs } = record;
  const port = state.deviceListen?.port ?? 0;

  return Object.freeze({
    id,
    model,
    link,
    address,
    port,
    engine,
    build,
    ...(appId === undefined ? {} : { appId }),
    pairedAt,
    online,
    latencyMs
  });
}

/**
 * The paired devices ordered by pairedAt, as fresh frozen copies.
 *
 * @param state - Hub state.
 * @returns The devices; [] while device mode is off (the records die with it).
 */
export function devicesOf(state: HubState): LinkedDevice[] {
  return [...state.devices.values()]
    .toSorted((left, right) => left.pairedAt - right.pairedAt)
    .map(record => linkedDevice(state, record));
}

/**
 * Emits `hub:device` (not awaited; a throw or a rejected promise of the emit is logged).
 *
 * @param ctx - Domain context of the hub.
 * @param event - The event.
 */
export function emitDevice(ctx: HubCtx, event: HubDeviceEvent): void {
  emitLogged(
    () => ctx.emit("hub:device", event),
    error =>
      ctx.log.error("hub:emit-failed", {
        event: "hub:device",
        kind: event.kind,
        error: String(error)
      })
  );
}
