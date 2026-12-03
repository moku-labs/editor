import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notification } from "../../../registry/protocol";
import { connect, redial } from "../../connection/loop";
import { memberOf } from "../../dispatch/params";
import { readFlags } from "../../pair-device";
import type { PageFlags } from "../../types";
import type { FakeSocket, TestDeps } from "../helpers";
import { BUILD, deviceDeps, editorNote, LAN, PAGE_FLAGS, socketOf } from "../helpers";

// ─────────────────────────────────────────────────────────────────────────────
// The build's link key on the phone: the pair names its id, a challenge is
// answered once per pairing socket, a refusal falls back to the code. Macs are
// computed here with node:crypto from the contract text.
// ─────────────────────────────────────────────────────────────────────────────

const ID = "0123456789abcdef";
const KEY = "5f".repeat(32);
const NONCE = "0a1b".repeat(8);

/** The flags of a debug build made on the computer with `--editor`. */
const KEY_FLAGS: PageFlags = { ...PAGE_FLAGS, linkKey: { id: ID, key: KEY } };

/** The hub's answer to a pairing. */
const PAIRED = { device: "d-7f3a", token: "9f2c-secret", engine: "0.14.12+9c41e0" };

/**
 * A phone with the key whose pairing socket is open.
 *
 * @param address - The address it dials.
 * @returns The deps and the socket.
 */
async function pairingPhone(address = LAN): Promise<{ deps: TestDeps; socket: FakeSocket }> {
  const deps = deviceDeps(address, { flags: KEY_FLAGS });
  await connect(deps);
  const socket = socketOf(deps);
  socket.open();
  return { deps, socket };
}

/**
 * The params member `name` of the messages of a method a socket sent.
 *
 * @param socket - The socket.
 * @param method - The method.
 * @param name - The member.
 * @returns The values.
 */
function sent(socket: FakeSocket, method: string, name: string): unknown[] {
  return socket
    .messages()
    .flatMap(message =>
      "method" in message && message.method === method ? [memberOf(message.params, name)] : []
    );
}

/**
 * The hub's challenge arrives on a socket.
 *
 * @param socket - The socket.
 * @param nonce - Its nonce.
 */
function challenge(socket: FakeSocket, nonce: string | number = NONCE): void {
  socket.emit("message", { data: editorNote("challenge", { nonce }) });
}

/**
 * The mac the hub expects, from the contract text.
 *
 * @param nonce - The nonce.
 * @param address - The address dialled.
 * @returns The mac.
 */
function macOf(nonce: string, address: string): string {
  return createHmac("sha256", Buffer.from(KEY, "hex"))
    .update(["moku-editor/link-key/v1", "phone", ID, nonce, address].join("\n"))
    .digest("hex");
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("readFlags", () => {
  it("reads __MOKU_GAME_LINK_KEY__ as <id>.<key>, and a malformed one as none", () => {
    expect(readFlags({ __MOKU_GAME_LINK_KEY__: `${ID}.${KEY}` }).linkKey).toEqual({
      id: ID,
      key: KEY
    });
    for (const value of [undefined, 5, "", ID, `${ID}.${KEY.toUpperCase()}`]) {
      expect(readFlags({ __MOKU_GAME_LINK_KEY__: value }).linkKey).toBeUndefined();
    }
  });
});

describe("the pair", () => {
  it("carries the id of the key, never the key, next to the code", async () => {
    const { deps, socket } = await pairingPhone();

    expect(socket.messages()).toEqual([
      notification("editor", "pair", {
        code: deps.state.pairing?.code ?? "",
        device: { engine: BUILD.engine ?? "", build: BUILD.id ?? "" },
        key: ID
      })
    ]);
    expect(socket.sent.join("")).not.toContain(KEY);
  });

  it("without a key is the same text as before", async () => {
    const deps = deviceDeps();
    await connect(deps);
    socketOf(deps).open();

    expect(socketOf(deps).sent).toEqual([
      `{"jsonrpc":"2.0","channel":"editor","method":"pair","params":{"code":"${String(deps.state.pairing?.code)}","device":{"engine":"0.14.12+9c41e0","build":"debug-20261014T160000Z"}}}`
    ]);
  });
});

describe("the challenge", () => {
  it.each([
    LAN,
    "[fe80::1]:47600"
  ])("is answered with the mac of the contract text and the address dialled (%s)", async address => {
    const { socket } = await pairingPhone(address);

    challenge(socket);

    expect(sent(socket, "proof", "mac")).toEqual([macOf(NONCE, address)]);
    expect(socket.sent.join("")).not.toContain(KEY);
  });

  it("is answered over the address dialled, not the one remembered or built in", async () => {
    // The wire (a candidate) is dialled while the last link and the build's address say the LAN.
    const wire = "127.0.0.1:47600";
    const deps = deviceDeps(wire, { flags: { ...KEY_FLAGS, editor: LAN } });
    deps.state.remembered = { v: 1, last: LAN, links: {} };
    await connect(deps);
    const socket = socketOf(deps);
    socket.open();

    challenge(socket);

    expect(sent(socket, "proof", "mac")).toEqual([macOf(NONCE, wire)]);
  });

  it("is answered once per socket (bug: a hub that collects macs)", async () => {
    const { socket } = await pairingPhone();

    challenge(socket);
    challenge(socket, "ff".repeat(16));

    expect(sent(socket, "proof", "mac")).toEqual([macOf(NONCE, LAN)]);
  });

  it("is answered again on the next pairing socket", async () => {
    const { deps, socket } = await pairingPhone();
    challenge(socket);
    socket.emit("close", { code: 1001, reason: "lan off" });
    await vi.advanceTimersByTimeAsync(1000);
    const next = socketOf(deps, 1);
    next.open();

    challenge(next, "ff".repeat(16));

    expect(sent(next, "proof", "mac")).toEqual([macOf("ff".repeat(16), LAN)]);
  });

  it.each([
    ["short", NONCE.slice(1)],
    ["long", `${NONCE}0`],
    ["upper case", NONCE.toUpperCase()],
    ["a number", 5]
  ])("with a bad nonce (%s) is ignored; a good one after it is answered", async (_name, nonce) => {
    const { socket } = await pairingPhone();

    challenge(socket, nonce);
    expect(sent(socket, "proof", "mac")).toEqual([]);
    challenge(socket);
    expect(sent(socket, "proof", "mac")).toEqual([macOf(NONCE, LAN)]);
  });

  it("is ignored without a key, on a linked socket and after paired", async () => {
    const plain = deviceDeps();
    await connect(plain);
    socketOf(plain).open();
    challenge(socketOf(plain));
    expect(sent(socketOf(plain), "proof", "mac")).toEqual([]);

    const linked = deviceDeps(LAN, { flags: KEY_FLAGS });
    linked.state.remembered.links[LAN] = { device: "d-7f3a", token: "t1" };
    await connect(linked);
    socketOf(linked).open();
    challenge(socketOf(linked));
    expect(sent(socketOf(linked), "proof", "mac")).toEqual([]);

    const { deps, socket } = await pairingPhone();
    socket.emit("message", { data: editorNote("paired", PAIRED) });
    deps.state.phase = "pairing";
    challenge(socket);
    expect(sent(socket, "proof", "mac")).toEqual([]);
  });

  it("is ignored on the socket the phone left, and the offer ends with it", async () => {
    const { deps, socket } = await pairingPhone();

    redial(deps);
    challenge(socket);

    expect(sent(socket, "proof", "mac")).toEqual([]);
    expect(deps.state.keyOffered).toBe(false);
  });
});

describe("a pair after a 4401 unpaired", () => {
  it("carries the key's id again, and a paired links it", async () => {
    const deps = deviceDeps(LAN, { flags: KEY_FLAGS });
    deps.state.remembered = {
      v: 1,
      last: LAN,
      links: { [LAN]: { device: "d-old", token: "t-old" } }
    };
    await connect(deps);
    const credentialed = socketOf(deps);
    credentialed.open();

    credentialed.emit("close", { code: 4401, reason: "unpaired" });
    const next = socketOf(deps, 1);
    next.open();

    expect(sent(next, "pair", "key")).toEqual([ID]);
    challenge(next);
    expect(sent(next, "proof", "mac")).toEqual([macOf(NONCE, LAN)]);
    next.emit("message", { data: editorNote("paired", PAIRED) });
    expect(deps.state.remembered.links[LAN]).toEqual({ device: "d-7f3a", token: "9f2c-secret" });
  });
});

describe("a refused key", () => {
  it("retries with the usual backoff, without the key and with the same code", async () => {
    const { deps, socket } = await pairingPhone();
    const [code] = sent(socket, "pair", "code");
    challenge(socket);

    socket.emit("close", { code: 1008, reason: "link key refused" });

    expect(deps.state.status).toEqual({
      kind: "lost",
      reason: "socket closed (1008): link key refused",
      lastFrame: 0,
      retryInMs: 1000
    });
    expect(deps.log.info).toHaveBeenCalledWith("bridge:link-key-refused", { address: LAN });
    await vi.advanceTimersByTimeAsync(1000);
    const next = socketOf(deps, 1);
    next.open();
    expect(sent(next, "pair", "key")).toEqual([undefined]);
    expect(sent(next, "pair", "code")).toEqual([code]);
    challenge(next);
    expect(sent(next, "proof", "mac")).toEqual([]);
  });

  it("is remembered for its address only: another computer is offered the key", async () => {
    const { deps, socket } = await pairingPhone();
    socket.emit("close", { code: 1008, reason: "link key refused" });

    deps.state.address = "192.168.1.6:47600";
    redial(deps);
    socketOf(deps, 1).open();
    deps.state.address = LAN;
    redial(deps);
    socketOf(deps, 2).open();

    expect(sent(socketOf(deps, 1), "pair", "key")).toEqual([ID]);
    expect(sent(socketOf(deps, 2), "pair", "key")).toEqual([undefined]);
  });

  it("is not assumed from another close", async () => {
    for (const close of [
      { code: 1008, reason: "pair first" },
      { code: 1008, reason: "pairing timed out" },
      { code: 1001, reason: "link key refused" }
    ]) {
      const { deps, socket } = await pairingPhone();
      socket.emit("close", close);
      await vi.advanceTimersByTimeAsync(1000);
      socketOf(deps, 1).open();

      expect(sent(socketOf(deps, 1), "pair", "key")).toEqual([ID]);
    }
  });
});

describe("the secrets", () => {
  it("are in no log line and no status event", async () => {
    const { deps, socket } = await pairingPhone();
    challenge(socket, "bad");
    challenge(socket);
    const mac = macOf(NONCE, LAN);
    challenge(socket);
    socket.emit("close", { code: 1008, reason: "link key refused" });

    const { log, emit } = deps;
    const said = JSON.stringify([
      log.info.mock.calls,
      log.debug.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
      emit.mock.calls,
      [...deps.linkStorage.items]
    ]);
    expect(sent(socket, "proof", "mac")).toEqual([mac]);
    expect(said).toContain("bridge:challenge-ignored");
    for (const secret of [ID, KEY, NONCE, mac]) expect(said).not.toContain(secret);
  });
});
