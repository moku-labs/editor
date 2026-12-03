/**
 * @file hub plugin — pairing (C4). A pairing socket must send `editor`/`pair` first (a code of
 * exactly four digits and what the phone is). An adb phone under `pairing: "lan"` is confirmed at
 * once; every other pairing waits in a FIFO queue and the CLI's `confirm` is asked one ticket at a
 * time. A confirmed phone gets a device record, `paired { device, token, engine }` and the event
 * `connected`; a refused or timed-out one is closed 1008 and its address cools down for 10 s. The
 * token is never logged. A LAN phone under `pairing: "lan"` whose `pair` names a usable link key is
 * sent a `challenge` instead of a question, and its `proof` pairs it (link key); the key, its id, the
 * nonce and the mac are never logged.
 */
import { randomBytes } from "node:crypto";
import type { Json, Message } from "../../registry/protocol";
import { isRequest, isResponse, notification } from "../../registry/protocol";
import { refreshAndPublish } from "../engine";
import type { PairParams } from "../protocol";
import {
  LINK_KEY_REFUSED,
  linkProofText,
  normalizeModel,
  parsePairParams,
  parseProofParams
} from "../protocol";
import { newToken, sameToken } from "../security/token";
import { sendJson, strike } from "../sockets/send";
import type {
  AgentConn,
  DeviceConn,
  DeviceRecord,
  HubCtx,
  HubState,
  LinkChallenge,
  PairConfirm,
  PairRequest,
  PairTicket
} from "../types";
import { linkKeysDirectory, proofOf, readLinkKey } from "./link-keys";
import {
  deviceIdFrom,
  emitDevice,
  hasRoom,
  linkedDevice,
  MAX_DEVICES,
  makeRoom,
  touchRecord
} from "./records";

/**
 * How long an address that was refused cannot pair again, in ms.
 */
export const PAIR_COOLDOWN_MS = 10_000;

/**
 * The most pairings waiting for the person at once (the one asked included).
 */
export const MAX_WAITING = 4;

/**
 * The least time between two `hub:pair-busy` log lines, in ms: a refused phone dials again and again.
 */
const BUSY_LOG_MS = 30_000;

/**
 * How long a pairing socket may stay open without a valid `pair`, in ms; then it closes 1008
 * `pair first`. A phone sends its `pair` right after the socket opens.
 */
export const PAIR_FIRST_MS = 5000;

/**
 * The most open pairing sockets (device sockets not paired yet) per peer address; a pairing
 * upgrade over it is answered 429 (check `cooldown`).
 */
export const MAX_PAIRING_SOCKETS = 4;

/**
 * What is full when a pairing is refused `pairing busy`.
 */
type BusyReason = "devices" | "waiting";

/**
 * Policy-violation close code.
 */
const POLICY_VIOLATION = 1008;

/**
 * The bytes of a challenge's nonce.
 */
const NONCE_BYTES = 16;

/**
 * The engine id `paired` carries before the hub published one.
 */
const UNKNOWN_ENGINE = "unknown";

/**
 * The pending ticket of a socket, asked or queued.
 *
 * @param state - Hub state.
 * @param conn - The connection number.
 * @returns The ticket, or undefined.
 */
function ticketOf(state: HubState, conn: number): PairTicket | undefined {
  const { asking, queue } = state.pairing;
  return asking?.conn === conn ? asking : queue.find(ticket => ticket.conn === conn);
}

/**
 * Removes a ticket from the queue or the asked slot and clears its timer. A ticket in neither
 * leaves both alone.
 *
 * @param state - Hub state.
 * @param ticket - The ticket.
 */
export function forget(state: HubState, ticket: PairTicket): void {
  clearTimeout(ticket.timer);
  const { pairing } = state;
  if (pairing.asking === ticket) {
    pairing.asking = undefined;
    return;
  }
  const index = pairing.queue.indexOf(ticket);
  if (index !== -1) pairing.queue.splice(index, 1);
}

/**
 * Starts the first-message deadline of a pairing socket: without a valid `pair` within
 * PAIR_FIRST_MS it closes 1008 `pair first`. The timer does not keep the process alive.
 *
 * @param conn - The pairing connection.
 * @param device - Its device side.
 */
export function armPairDeadline(conn: AgentConn, device: DeviceConn): void {
  const timer = setTimeout(() => {
    device.deadline = undefined;
    conn.socket.close(POLICY_VIOLATION, "pair first");
  }, PAIR_FIRST_MS);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
  device.deadline = timer;
}

/**
 * Clears the first-message deadline of a device connection, if any.
 *
 * @param device - The device side of the connection.
 */
export function clearPairDeadline(device: DeviceConn): void {
  if (device.deadline !== undefined) clearTimeout(device.deadline);
  device.deadline = undefined;
}

/**
 * The open pairing sockets (device connections not paired yet) of a peer address.
 *
 * @param state - Hub state.
 * @param address - The peer address.
 * @returns How many are open.
 */
export function pairingSocketsOf(state: HubState, address: string): number {
  let count = 0;
  for (const conn of state.conns.values()) {
    const device = conn.kind === "agent" ? conn.device : undefined;
    if (device?.id === undefined && device?.address === address) count += 1;
  }
  return count;
}

/**
 * Why a new pairing is refused `pairing busy`: MAX_DEVICES phones are connected, or MAX_WAITING
 * pairings wait for the person. A phone that is away holds no slot against a new one.
 *
 * @param state - Hub state.
 * @returns The reason, or undefined when the pairing may go on.
 */
function busyReason(state: HubState): BusyReason | undefined {
  const { pairing } = state;
  const waiting = pairing.queue.length + (pairing.asking === undefined ? 0 : 1);
  if (!hasRoom(state)) return "devices";

  return waiting >= MAX_WAITING ? "waiting" : undefined;
}

/**
 * Refuses a pairing for want of room: the socket closes 1008 `pairing busy`, without a cooldown.
 * Logged `hub:pair-busy` at most once in BUSY_LOG_MS.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection.
 * @param request - What the phone sent.
 * @param reason - What is full.
 */
function refuseBusy(ctx: HubCtx, conn: AgentConn, request: PairRequest, reason: BusyReason): void {
  const { pairing } = ctx.state;
  const now = Date.now();
  if (pairing.busyLoggedAt === undefined || now - pairing.busyLoggedAt >= BUSY_LOG_MS) {
    pairing.busyLoggedAt = now;
    const { address, model } = request;
    const max = reason === "devices" ? MAX_DEVICES : MAX_WAITING;
    ctx.log.info("hub:pair-busy", { address, model, reason, max });
  }
  conn.socket.close(POLICY_VIOLATION, "pairing busy");
}

/**
 * Pairs a phone: a device record with a fresh id and token, the connection becomes paired, the
 * phone gets `paired { device, token, engine }`, `connected` is emitted and the computer's engine
 * is refreshed through files. Logged `hub:paired` without the token, with `linkKey: true` when the
 * build's key paired it. With all slots taken, a phone that is away gives its slot up; with all of
 * them connected the pairing is refused busy.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection.
 * @param request - What the phone sent.
 * @param byKey - The phone proved its link key; nobody was asked.
 */
function confirmPairing(ctx: HubCtx, conn: AgentConn, request: PairRequest, byKey = false): void {
  const { state } = ctx;
  if (!makeRoom(ctx)) {
    refuseBusy(ctx, conn, request, "devices");
    return;
  }

  const id = deviceIdFrom(state.devices);
  const token = newToken();
  const record: DeviceRecord = {
    id,
    token,
    model: request.model,
    link: request.link,
    address: request.address,
    engine: request.engine,
    build: request.build,
    ...(request.appId === undefined ? {} : { appId: request.appId }),
    pairedAt: Date.now(),
    conn: conn.conn,
    logs: new Map(),
    // eslint-disable-next-line unicorn/no-null -- null is "no pong yet" on LinkedDevice.latencyMs
    latencyMs: null
  };
  touchRecord(state, record);
  if (conn.device !== undefined) {
    conn.device.id = id;
    // Only a paired connection is pinged: the silence counts from here, not from the open.
    conn.device.heardAt = record.pairedAt;
  }

  const engine = state.engineId ?? UNKNOWN_ENGINE;
  sendJson(conn, notification("editor", "paired", { device: id, token, engine }));
  ctx.log.info("hub:paired", {
    id,
    model: request.model,
    link: request.link,
    ...(byKey ? { linkKey: true } : {})
  });
  emitDevice(ctx, { kind: "connected", device: linkedDevice(state, record) });
  void refreshAndPublish(ctx);
}

/**
 * Refuses a pairing: the socket closes 1008 with the reason and the address cools down.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection.
 * @param request - What the phone sent.
 * @param reason - "pairing refused", "pairing timed out" or "link key refused".
 */
function refusePairing(ctx: HubCtx, conn: AgentConn, request: PairRequest, reason: string): void {
  ctx.state.pairing.cooldown.set(request.address, Date.now() + PAIR_COOLDOWN_MS);
  ctx.log.info("hub:pair-refused", { address: request.address, model: request.model });
  conn.socket.close(POLICY_VIOLATION, reason);
}

/**
 * The person's answer: true pairs. A throw or a rejection is a refusal, logged `hub:pair-failed`
 * unless the question was aborted meanwhile.
 *
 * @param ctx - Domain context of the hub.
 * @param confirm - The CLI's callback.
 * @param ticket - The ticket asked.
 * @returns Whether the person confirmed.
 */
async function answerOf(ctx: HubCtx, confirm: PairConfirm, ticket: PairTicket): Promise<boolean> {
  try {
    return (await confirm(ticket.request, ticket.abort.signal)) === true;
  } catch (error) {
    if (!ticket.abort.signal.aborted) ctx.log.warn("hub:pair-failed", { error: String(error) });
    return false;
  }
}

/**
 * Asks the person about one ticket and acts on the answer, then asks about the next. An answer
 * that comes after the question was aborted (the phone left, the wait ran out, device mode
 * stopped) changes nothing.
 *
 * @param ctx - Domain context of the hub.
 * @param confirm - The CLI's callback.
 * @param ticket - The ticket asked.
 */
async function ask(ctx: HubCtx, confirm: PairConfirm, ticket: PairTicket): Promise<void> {
  const yes = await answerOf(ctx, confirm, ticket);
  if (ticket.abort.signal.aborted) return;

  forget(ctx.state, ticket);
  // The socket is open: its close would have aborted the question.
  const conn = ctx.state.conns.get(ticket.conn);
  if (conn?.kind === "agent" && yes) confirmPairing(ctx, conn, ticket.request);
  else if (conn?.kind === "agent") refusePairing(ctx, conn, ticket.request, "pairing refused");
  askNext(ctx);
}

/**
 * Asks the person about the next waiting ticket when nobody is being asked: a terminal asks one
 * question at a time.
 *
 * @param ctx - Domain context of the hub.
 */
function askNext(ctx: HubCtx): void {
  const { pairing, confirm } = ctx.state;
  if (pairing.asking !== undefined || confirm === undefined) return;

  const ticket = pairing.queue.shift();
  if (ticket === undefined) return;

  pairing.asking = ticket;
  void ask(ctx, confirm, ticket);
}

/**
 * The wait of a ticket ran out: its question is aborted, the socket closes 1008 `pairing timed
 * out` and the address cools down.
 *
 * @param ctx - Domain context of the hub.
 * @param ticket - The ticket.
 */
function timeOut(ctx: HubCtx, ticket: PairTicket): void {
  ticket.abort.abort();
  forget(ctx.state, ticket);
  const conn = ctx.state.conns.get(ticket.conn);
  if (conn?.kind === "agent") refusePairing(ctx, conn, ticket.request, "pairing timed out");
  askNext(ctx);
}

/**
 * Queues a ticket for the person, with its timer of `pairTimeoutMs`, and asks when nobody is
 * being asked.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection number.
 * @param request - What the phone sent.
 */
function enqueue(ctx: HubCtx, conn: number, request: PairRequest): void {
  const ticket: PairTicket = {
    conn,
    request,
    abort: new AbortController(),
    timer: setTimeout(() => timeOut(ctx, ticket), ctx.config.pairTimeoutMs)
  };
  ctx.state.pairing.queue.push(ticket);
  askNext(ctx);
}

/**
 * The pairing as the person is asked about it, from what the phone sent.
 *
 * @param params - The checked `pair` params.
 * @param device - The device side of the connection.
 * @returns The request.
 */
function requestOf(params: PairParams, device: DeviceConn): PairRequest {
  return {
    code: params.code,
    model: normalizeModel(params.device.model),
    address: device.address,
    link: device.link,
    // eslint-disable-next-line unicorn/no-null -- null is "not reported" on PairRequest
    engine: params.device.engine ?? null,
    // eslint-disable-next-line unicorn/no-null -- null is "not reported" on PairRequest
    build: params.device.build ?? null,
    ...(params.device.appId === undefined ? {} : { appId: params.device.appId })
  };
}

/**
 * The link key of an id, when it is usable now.
 *
 * @param ctx - Domain context of the hub.
 * @param id - The key's id.
 * @returns The key bytes, or undefined.
 */
function usableKey(ctx: HubCtx, id: string): ReturnType<typeof readLinkKey> {
  return readLinkKey(linkKeysDirectory(ctx.config.linkKeys), id, Date.now());
}

/**
 * The link-key challenge of a pairing: only for a LAN phone under `pairing: "lan"`, with the LAN
 * listener on (its address is part of the proof) and an id that names a usable key. It ends with
 * PAIR_FIRST_MS or `pairTimeoutMs`, whichever is shorter.
 *
 * @param ctx - Domain context of the hub.
 * @param id - The id the phone named, if any.
 * @param request - The pairing.
 * @returns The challenge with a fresh nonce, or undefined: the phone goes by its code.
 */
function challengeFor(
  ctx: HubCtx,
  id: string | undefined,
  request: PairRequest
): LinkChallenge | undefined {
  const listening = typeof ctx.state.deviceListen?.lan === "string";
  const isLanPairing = request.link === "lan" && ctx.config.pairing === "lan" && listening;
  if (!isLanPairing) return undefined;

  const isKeyUsable = id !== undefined && usableKey(ctx, id) !== undefined;
  if (!isKeyUsable) return undefined;

  return {
    request,
    id,
    nonce: randomBytes(NONCE_BYTES).toString("hex"),
    until: Date.now() + Math.min(PAIR_FIRST_MS, ctx.config.pairTimeoutMs)
  };
}

/**
 * A `pair`: malformed params, a second one while the first waits, and one on a socket that had its
 * challenge are a strike (the first-message deadline keeps running); a full house closes 1008
 * `pairing busy`. A phone with a usable link key gets its `challenge` (the deadline keeps running);
 * any other `pair` clears the deadline: an adb phone under `pairing: "lan"` pairs at once; every
 * other phone waits for the person.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection.
 * @param device - Its device side.
 * @param raw - The params as they arrived.
 */
function onPair(ctx: HubCtx, conn: AgentConn, device: DeviceConn, raw: Json | undefined): void {
  const { state, config } = ctx;
  const params = parsePairParams(raw);
  const waiting = ticketOf(state, conn.conn) !== undefined || device.challenged;

  // Intent: a malformed pair, or one on a socket already waiting, is a strike and nothing else.
  if (params === undefined || waiting) {
    strike(conn);
    return;
  }
  // Intent: a full house is told at once, before the phone is challenged or the person asked.
  const request = requestOf(params, device);
  const busy = busyReason(state);
  if (busy !== undefined) {
    refuseBusy(ctx, conn, request, busy);
    return;
  }

  // Intent: a usable link key replaces the question: the deadline stays, the proof pairs.
  const challenge = challengeFor(ctx, params.key, request);
  if (challenge !== undefined) {
    device.challenge = challenge;
    device.challenged = true;
    sendJson(conn, notification("editor", "challenge", { nonce: challenge.nonce }));
    return;
  }

  // Intent: every other pair is answered by a person (or by the wire's trust), so the deadline goes.
  clearPairDeadline(device);
  if (request.link === "adb" && config.pairing === "lan") confirmPairing(ctx, conn, request);
  else enqueue(ctx, conn.conn, request);
}

/**
 * True for the proof of a challenge: in time, well-formed, and the mac of this socket's nonce and
 * this computer's own LAN address under the key as it is stored now (a key revoked since the
 * challenge proves nothing). The compare is timing-safe.
 *
 * @param ctx - Domain context of the hub.
 * @param challenge - The challenge.
 * @param raw - The params as they arrived.
 * @returns Whether the phone proved the key.
 */
function isProven(ctx: HubCtx, challenge: LinkChallenge, raw: Json | undefined): boolean {
  const proof = parseProofParams(raw);
  const lan = ctx.state.deviceListen?.lan;
  const isLate = Date.now() >= challenge.until;
  const isUnanswerable = proof === undefined || typeof lan !== "string";
  if (isUnanswerable || isLate) return false;

  const key = usableKey(ctx, challenge.id);
  if (key === undefined) return false;
  return sameToken(proof.mac, proofOf(key, linkProofText(challenge.id, challenge.nonce, lan)));
}

/**
 * A `proof`, the answer to the socket's challenge, which it uses up. Without a challenge the socket
 * closes 1008 `pair first`. A proof that fails is refused (`link key refused`, the cooldown); one
 * that holds pairs the phone, unless the house filled up meanwhile (1008 `pairing busy`).
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection.
 * @param device - Its device side.
 * @param raw - The params as they arrived.
 */
function onProof(ctx: HubCtx, conn: AgentConn, device: DeviceConn, raw: Json | undefined): void {
  const { challenge } = device;
  device.challenge = undefined;
  if (challenge === undefined) {
    conn.socket.close(POLICY_VIOLATION, "pair first");
    return;
  }

  clearPairDeadline(device);
  if (!isProven(ctx, challenge, raw)) {
    refusePairing(ctx, conn, challenge.request, LINK_KEY_REFUSED);
    return;
  }

  const busy = busyReason(ctx.state);
  if (busy === undefined) confirmPairing(ctx, conn, challenge.request, true);
  else refuseBusy(ctx, conn, challenge.request, busy);
}

/**
 * One message of a pairing socket (a device connection without an id): an `editor`/`pair` or the
 * `editor`/`proof` of its challenge; anything else closes it 1008 `pair first`.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The pairing connection.
 * @param device - Its device side.
 * @param message - The decoded message.
 */
export function onPairingMessage(
  ctx: HubCtx,
  conn: AgentConn,
  device: DeviceConn,
  message: Message
): void {
  const note = isResponse(message) || isRequest(message) ? undefined : message;
  const method = note?.channel === "editor" ? note.method : undefined;
  if (method === "pair") onPair(ctx, conn, device, note?.params);
  else if (method === "proof") onProof(ctx, conn, device, note?.params);
  else conn.socket.close(POLICY_VIOLATION, "pair first");
}

/**
 * A pairing socket closed: its question, asked or queued, is aborted (a late answer pairs
 * nothing) and the next one is asked. Nothing is emitted and no cooldown starts.
 *
 * @param ctx - Domain context of the hub.
 * @param conn - The connection number.
 */
export function abortPairing(ctx: HubCtx, conn: number): void {
  const ticket = ticketOf(ctx.state, conn);
  if (ticket === undefined) return;

  ticket.abort.abort();
  forget(ctx.state, ticket);
  askNext(ctx);
}

/**
 * Aborts every pending pairing and clears its timer (device mode off). State only: it neither
 * logs nor emits.
 *
 * @param state - Hub state.
 */
export function abortAllPairings(state: HubState): void {
  const { pairing } = state;
  const tickets = pairing.asking === undefined ? pairing.queue : [pairing.asking, ...pairing.queue];
  for (const ticket of tickets) {
    clearTimeout(ticket.timer);
    ticket.abort.abort();
  }
  pairing.queue = [];
  pairing.asking = undefined;
}
