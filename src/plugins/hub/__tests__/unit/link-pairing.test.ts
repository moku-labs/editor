/* eslint-disable sonarjs/no-hardcoded-ip -- LAN phone addresses are the cases under test */
import { chmodSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notification } from "../../../registry/protocol";
import { stopDevices, stopLan } from "../../device/listen";
import { PAIR_COOLDOWN_MS, PAIR_FIRST_MS } from "../../device/pairing";
import { devicesOf } from "../../device/records";
import type { HubConfig } from "../../types";
import type { DeviceHarness, FakeSocket } from "../helpers";
import { createDeviceHarness, pairAdb, pairOf, paramsOf } from "../helpers";
import {
  KEY,
  KEY_ID,
  keyDirectory,
  LIFE_MS,
  macOf,
  pairWithKey,
  writeKey
} from "../link-key-helpers";

// ─────────────────────────────────────────────────────────────────────────────
// Pairing by the build's link key: a LAN phone under pairing "lan" whose key is
// usable is challenged instead of asked. COMPUTER is the hub's own LAN text,
// PHONE the phone's address. Macs come from node:crypto and the contract text.
// ─────────────────────────────────────────────────────────────────────────────

const PHONE = "192.168.1.23";
const COMPUTER = "192.168.1.5:47600";
const NOW = 1_800_000_000_000;

let directory: string;

/**
 * Device mode with the LAN listener on and the test key directory.
 *
 * @param overrides - Config fields to change.
 * @returns The harness.
 */
function lanMode(overrides: Partial<HubConfig> = {}): Promise<DeviceHarness> {
  return createDeviceHarness({
    deviceLan: true,
    lanAddress: "192.168.1.5",
    linkKeys: directory,
    ...overrides
  });
}

/**
 * A LAN phone that sent its pair with the key's id.
 *
 * @param harness - The harness.
 * @param address - Its address.
 * @returns The socket.
 */
function offer(harness: DeviceHarness, address = PHONE): FakeSocket {
  const socket = harness.device({ link: "lan", address });
  harness.send(socket, pairWithKey());
  return socket;
}

/**
 * The nonce of the challenge a socket got.
 *
 * @param socket - The socket.
 * @returns The nonce.
 */
function nonceOf(socket: FakeSocket): string {
  const nonce = paramsOf(socket.notes("editor", "challenge")[0])?.nonce;
  if (typeof nonce !== "string") throw new Error("not challenged");
  return nonce;
}

/**
 * Sends a proof.
 *
 * @param harness - The harness.
 * @param socket - The socket.
 * @param mac - The mac; by default the right one for this socket.
 */
function prove(
  harness: DeviceHarness,
  socket: FakeSocket,
  mac = macOf({ nonce: nonceOf(socket), address: COMPUTER })
): void {
  harness.send(socket, notification("editor", "proof", { mac }));
}

/**
 * Asserts a phone is asked by its code as before the link key.
 *
 * @param harness - The harness.
 * @param socket - The phone's socket.
 */
function expectAsked(harness: DeviceHarness, socket: FakeSocket): void {
  expect(socket.notes("editor", "challenge")).toEqual([]);
  expect(harness.asked.map(question => question.request.code)).toEqual(["4821"]);
  expect(harness.agentConn(socket).invalid).toBe(0);
  expect(socket.closes).toEqual([]);
}

/**
 * Asserts a proof was refused: the close, the cooldown, the log line, nothing paired.
 *
 * @param harness - The harness.
 * @param socket - The phone's socket.
 */
function expectRefused(harness: DeviceHarness, socket: FakeSocket): void {
  expect(socket.closes).toEqual([{ code: 1008, reason: "link key refused" }]);
  expect(harness.ctx.state.pairing.cooldown.get(PHONE)).toBe(Date.now() + PAIR_COOLDOWN_MS);
  expect(harness.ctx.log.info.mock.calls).toEqual([
    ["hub:pair-refused", { address: PHONE, model: "SM-A266B" }]
  ]);
  expect(harness.ctx.state.devices.size).toBe(0);
  expect(socket.notes("editor", "paired")).toEqual([]);
  expect(harness.confirm).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  directory = keyDirectory();
  writeKey(directory, NOW + LIFE_MS);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

describe("a phone with a usable link key", () => {
  it("is challenged and linked without a question, logged linkKey: true", async () => {
    const harness = await lanMode();
    const socket = offer(harness);

    expect(socket.messages()).toEqual([
      notification("editor", "challenge", { nonce: expect.stringMatching(/^[0-9a-f]{32}$/) })
    ]);
    prove(harness, socket);

    const paired = paramsOf(socket.notes("editor", "paired")[0]);
    expect(paired).toMatchObject({
      device: expect.stringMatching(/^d-/),
      token: expect.any(String)
    });
    expect(harness.confirm).not.toHaveBeenCalled();
    expect(harness.ctx.log.info.mock.calls).toEqual([
      ["hub:paired", { id: paired?.device, model: "SM-A266B", link: "lan", linkKey: true }]
    ]);
    expect(devicesOf(harness.ctx.state)).toMatchObject([
      { model: "SM-A266B", link: "lan", address: PHONE, appId: "com.mokulabs.timber.debug" }
    ]);
    // The first-message deadline is off: the link stays.
    vi.advanceTimersByTime(PAIR_FIRST_MS);
    expect(socket.closes).toEqual([]);
  });

  it("links again with a restarted computer and as another app of the same build key", async () => {
    const first = await lanMode();
    prove(first, offer(first));
    const restarted = await lanMode();
    const socket = restarted.device({ link: "lan", address: PHONE });

    restarted.send(socket, pairWithKey(KEY_ID, "com.mokulabs.other.debug"));
    prove(restarted, socket);

    expect(devicesOf(restarted.ctx.state)).toMatchObject([{ appId: "com.mokulabs.other.debug" }]);
  });

  it("gets a fresh nonce on every socket", async () => {
    const harness = await lanMode();

    expect(nonceOf(offer(harness))).not.toBe(nonceOf(offer(harness)));
  });

  it("is not logged linkKey when its person typed the code", async () => {
    const harness = await lanMode();
    const socket = harness.device({ link: "lan", address: PHONE });
    harness.send(socket, pairOf());
    harness.asked[0]?.answer.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    const [event, fields] = harness.ctx.log.info.mock.calls[0] ?? [];
    expect(event).toBe("hub:paired");
    expect(fields).not.toHaveProperty("linkKey");
  });
});

describe("a refused proof", () => {
  it("wrong mac: closed, cooled down, logged, nothing paired", async () => {
    const harness = await lanMode();
    const socket = offer(harness);

    prove(harness, socket, "0".repeat(64));

    expectRefused(harness, socket);
  });

  it.each([
    ["no params", undefined],
    ["a short mac", { mac: "0f" }],
    ["a mac that is no text", { mac: 5 }]
  ])("malformed (%s) is a refusal, not a strike", async (_name, params) => {
    const harness = await lanMode();
    const socket = offer(harness);

    harness.send(socket, notification("editor", "proof", params));

    expectRefused(harness, socket);
    expect(harness.agentConn(socket).invalid).toBe(0);
  });

  it("is refused an upper-case mac: the wire is lower case", async () => {
    const harness = await lanMode();
    const socket = offer(harness);

    prove(harness, socket, macOf({ nonce: nonceOf(socket), address: COMPUTER }).toUpperCase());

    expectRefused(harness, socket);
  });

  it.each([
    ["another address (a proof relayed from another computer)", { address: "192.168.1.6:47600" }],
    ["another key", { key: "00".repeat(32) }],
    ["another id", { id: "f".repeat(16) }]
  ])("made for %s", async (_name, parts) => {
    const harness = await lanMode();
    const socket = offer(harness);

    prove(harness, socket, macOf({ nonce: nonceOf(socket), address: COMPUTER, ...parts }));

    expectRefused(harness, socket);
  });

  it("replayed from another socket", async () => {
    const harness = await lanMode();
    const heard = offer(harness, "192.168.1.24");
    const socket = offer(harness);

    prove(harness, socket, macOf({ nonce: nonceOf(heard), address: COMPUTER }));

    expectRefused(harness, socket);
  });

  it("late: the challenge ends with pairTimeoutMs when that is shorter than the deadline", async () => {
    const harness = await lanMode({ pairTimeoutMs: 1000 });
    const inTime = offer(harness, "192.168.1.24");
    const socket = offer(harness);

    vi.advanceTimersByTime(999);
    prove(harness, inTime);
    expect(inTime.notes("editor", "paired")).toHaveLength(1);
    vi.advanceTimersByTime(1);
    harness.ctx.state.devices.clear();
    harness.ctx.log.info.mockClear();
    prove(harness, socket);

    expectRefused(harness, socket);
  });

  it("after the key was revoked, replaced or ran out since the challenge", async () => {
    const changes = [
      () => rmSync(directory, { recursive: true }),
      () => writeKey(directory, NOW + LIFE_MS, { key: "00".repeat(32) }),
      () => writeKey(directory, NOW)
    ];
    for (const change of changes) {
      rmSync(directory, { recursive: true, force: true });
      directory = keyDirectory();
      writeKey(directory, NOW + LIFE_MS);
      const harness = await lanMode();
      const socket = offer(harness);

      change();
      prove(harness, socket);

      expectRefused(harness, socket);
    }
  });

  it("in a full house is still refused as a link key, with the cooldown (not told pairing busy)", async () => {
    const harness = await lanMode();
    const socket = offer(harness);
    for (let index = 0; index < 16; index += 1) pairAdb(harness);

    prove(harness, socket, "0".repeat(64));

    expect(socket.closes).toEqual([{ code: 1008, reason: "link key refused" }]);
    expect(harness.ctx.state.pairing.cooldown.get(PHONE)).toBe(Date.now() + PAIR_COOLDOWN_MS);
    expect(harness.ctx.state.devices.size).toBe(16);
  });

  it("uses the challenge up: the right proof after a wrong one pairs nothing, and the socket gets no second challenge", async () => {
    const harness = await lanMode();
    const socket = offer(harness);
    prove(harness, socket, "0".repeat(64));

    prove(harness, socket);
    harness.send(socket, pairWithKey());

    expect(socket.closes).toEqual([
      { code: 1008, reason: "link key refused" },
      { code: 1008, reason: "pair first" }
    ]);
    expect(socket.notes("editor", "challenge")).toHaveLength(1);
    expect(harness.agentConn(socket).invalid).toBe(1);
    expect(harness.ctx.state.devices.size).toBe(0);
    expect(harness.confirm).not.toHaveBeenCalled();
  });
});

describe("the challenge and the socket's life", () => {
  it("counts a second pair while the challenge waits as a strike, and still takes the proof", async () => {
    const harness = await lanMode();
    const socket = offer(harness);

    harness.send(socket, pairWithKey());
    harness.send(socket, pairOf());

    expect(harness.agentConn(socket).invalid).toBe(2);
    expect(socket.notes("editor", "challenge")).toHaveLength(1);
    expect(harness.confirm).not.toHaveBeenCalled();
    prove(harness, socket);
    expect(socket.notes("editor", "paired")).toHaveLength(1);
  });

  it("closes a proof without a challenge 1008 pair first, also while the person is asked", async () => {
    const harness = await lanMode();
    const first = harness.device({ link: "lan", address: PHONE });
    const asked = harness.device({ link: "lan", address: "192.168.1.24" });
    harness.send(asked, pairOf());

    prove(harness, first, "0".repeat(64));
    prove(harness, asked, "0".repeat(64));

    expect(first.closes).toEqual([{ code: 1008, reason: "pair first" }]);
    expect(asked.closes).toEqual([{ code: 1008, reason: "pair first" }]);
    expect(harness.ctx.state.pairing.cooldown.size).toBe(0);
  });

  it("keeps the first-message deadline running: no proof closes 1008 pair first, without a cooldown", async () => {
    const harness = await lanMode();
    const socket = harness.device({ link: "lan", address: PHONE });
    vi.advanceTimersByTime(PAIR_FIRST_MS - 1);
    harness.send(socket, pairWithKey());
    expect(socket.closes).toEqual([]);

    vi.advanceTimersByTime(1);

    expect(socket.closes).toEqual([{ code: 1008, reason: "pair first" }]);
    expect(harness.ctx.state.pairing.cooldown.size).toBe(0);
    expect(harness.ctx.log.info).not.toHaveBeenCalled();
  });

  it("drops the challenge when the LAN listener or device mode goes off: a late proof pairs nothing", async () => {
    for (const stop of [stopLan, stopDevices]) {
      const harness = await lanMode();
      const socket = offer(harness);

      await stop(harness.ctx);
      prove(harness, socket);

      expect(socket.closes.map(close => close.reason)).toEqual([
        stop === stopLan ? "lan off" : "device mode off",
        "pair first"
      ]);
      expect(socket.notes("editor", "paired")).toEqual([]);
      expect(harness.ctx.state.devices.size).toBe(0);
      expect(harness.ctx.state.pairing.cooldown.size).toBe(0);
    }
  });

  it("checks for a full house before the challenge and again at the proof, without a cooldown", async () => {
    const harness = await lanMode();
    const challenged = offer(harness);
    for (let index = 0; index < 16; index += 1) pairAdb(harness);
    const late = offer(harness, "192.168.1.24");

    prove(harness, challenged);

    expect(late.closes).toEqual([{ code: 1008, reason: "pairing busy" }]);
    expect(late.notes("editor", "challenge")).toEqual([]);
    expect(challenged.closes).toEqual([{ code: 1008, reason: "pairing busy" }]);
    expect(harness.ctx.state.devices.size).toBe(16);
    expect(harness.ctx.state.pairing.cooldown.size).toBe(0);
  });
});

describe("who is never challenged", () => {
  it("a phone by wire: linked at once as before", async () => {
    const harness = await lanMode();
    const socket = harness.device({ link: "adb", address: "127.0.0.1" });

    harness.send(socket, pairWithKey());

    expect(socket.messages().map(message => "method" in message && message.method)).toEqual([
      "paired"
    ]);
  });

  it('any phone under pairing: "always"', async () => {
    for (const link of ["lan", "adb"] as const) {
      const harness = await lanMode({ pairing: "always" });
      const socket = harness.device({ link, address: PHONE });

      harness.send(socket, pairWithKey());

      expectAsked(harness, socket);
    }
  });

  it("a phone whose computer has no LAN listener to prove", async () => {
    const harness = await lanMode({ deviceLan: false });

    expectAsked(harness, offer(harness));
  });

  it("a phone without a usable key: none, malformed, unknown, shared with the group", async () => {
    for (const key of ["../../etc/passwd", "f".repeat(16)]) {
      const harness = await lanMode();
      const socket = harness.device({ link: "lan", address: PHONE });
      harness.send(socket, pairWithKey(key));
      expectAsked(harness, socket);
    }

    chmodSync(directory, 0o750);
    const harness = await lanMode();
    expectAsked(harness, offer(harness));
  });

  it("a phone asked by code keeps its whole time: the deadline is off", async () => {
    const harness = await lanMode();
    const socket = harness.device({ link: "lan", address: PHONE });
    harness.send(socket, pairWithKey("f".repeat(16)));

    vi.advanceTimersByTime(PAIR_FIRST_MS);

    expect(socket.closes).toEqual([]);
  });
});

describe("the secrets", () => {
  it("are in no log line, event, device record or reported device", async () => {
    const harness = await lanMode();
    const linked = offer(harness);
    const refused = offer(harness, "192.168.1.24");
    const wrong = "0".repeat(64);
    // A phone whose id is unknown goes by its code; the id it named is no secret to keep, but it
    // is the id of a build's key and goes nowhere.
    const unknown = "f".repeat(16);
    const byCode = harness.device({ link: "lan", address: "192.168.1.25" });
    harness.send(byCode, pairWithKey(unknown));
    prove(harness, linked);
    prove(harness, refused, wrong);
    harness.close(refused);
    harness.asked[0]?.answer.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    const { log, emit, state } = harness.ctx;
    const said = JSON.stringify([
      log.info.mock.calls,
      log.debug.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
      emit.mock.calls,
      [...state.devices.values()],
      devicesOf(state),
      linked.notes("editor", "paired")
    ]);

    expect(said).toContain("hub:paired");
    expect(said).toContain("hub:pair-refused");
    expect(byCode.notes("editor", "paired")).toHaveLength(1);
    for (const nonce of [nonceOf(linked), nonceOf(refused)]) {
      expect(said).not.toContain(nonce);
      expect(said).not.toContain(macOf({ nonce, address: COMPUTER }));
    }
    for (const secret of [KEY, KEY_ID, unknown, wrong]) expect(said).not.toContain(secret);
  });
});
