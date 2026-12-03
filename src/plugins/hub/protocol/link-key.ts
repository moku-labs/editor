/**
 * @file Link-key wire module (hub/protocol, runtime-free, imports nothing): the close reason, the
 * format of a build's link key (`<id>.<key>`, a contract with the engine), the params of the
 * `challenge` and `proof` notifications and the text both sides take the HMAC of. No cryptography
 * here: the hub and the bridge each bring their own HMAC.
 */

/**
 * The WebSocket close reason (code 1008) after a wrong, late or malformed `proof`: the phone tries
 * again by its code.
 */
export const LINK_KEY_REFUSED = "link key refused";

/**
 * A build's link key: the public id the phone names in `pair`, and the secret it proves with. The
 * key never crosses the network.
 *
 * @example
 * ```ts
 * const linkKey: LinkKey = { id: "0123456789abcdef", key: "ab".repeat(32) };
 * ```
 */
export type LinkKey = {
  /** 16 lower-case hex digits: the name of the key's file on the computer. */
  readonly id: string;
  /** 64 lower-case hex digits: 32 secret bytes. Never logged, never sent. */
  readonly key: string;
};

/**
 * Params of the hub→device editor-channel notification `challenge`.
 *
 * @example
 * ```ts
 * const challenge: ChallengeParams = { nonce: "00112233445566778899aabbccddeeff" };
 * ```
 */
export type ChallengeParams = {
  /** 32 lower-case hex digits, random, one per socket. */
  readonly nonce: string;
};

/**
 * Params of the device→hub editor-channel notification `proof`.
 *
 * @example
 * ```ts
 * const proof: ProofParams = { mac: "ab".repeat(32) };
 * ```
 */
export type ProofParams = {
  /** 64 lower-case hex digits: HMAC-SHA256 of `linkProofText` under the key's bytes. */
  readonly mac: string;
};

/** The global's text: the id, a dot, the key. */
const LINK_KEY = /^([0-9a-f]{16})\.([0-9a-f]{64})$/;

/** A link key's id. */
const LINK_KEY_ID = /^[0-9a-f]{16}$/;

/** A challenge's nonce. */
const NONCE = /^[0-9a-f]{32}$/;

/** A proof's mac. */
const MAC = /^[0-9a-f]{64}$/;

/** The first line of the proof text: what is proven, and the version of the text. */
const PROOF_DOMAIN = "moku-editor/link-key/v1";

/** The second line of the proof text: who proves. */
const PROOF_ROLE = "phone";

/**
 * A string member of notification params, when it matches its pattern.
 *
 * @param params - The params as they arrived.
 * @param name - The member.
 * @param pattern - What it must look like.
 * @returns The text, or undefined.
 * @example
 * ```ts
 * memberText({ mac: "xyz" }, "mac", /^[0-9a-f]{64}$/); // undefined
 * ```
 */
function memberText(params: unknown, name: string, pattern: RegExp): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;

  const value: unknown = Reflect.get(params, name);
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

/**
 * Reads a build's `__MOKU_GAME_LINK_KEY__`: `<id>.<key>`, 16 and 64 lower-case hex digits.
 *
 * @param text - The global's value.
 * @returns The key, or undefined when there is none or it is malformed.
 * @example
 * ```ts
 * parseLinkKey(`0123456789abcdef.${"ab".repeat(32)}`)?.id; // "0123456789abcdef"
 * parseLinkKey("0123456789abcdef"); // undefined
 * ```
 */
export function parseLinkKey(text: unknown): LinkKey | undefined {
  const found = typeof text === "string" ? LINK_KEY.exec(text) : undefined;
  const id = found?.[1];
  const key = found?.[2];
  return id === undefined || key === undefined ? undefined : { id, key };
}

/**
 * Whether a value is a link key's id: exactly 16 lower-case hex digits, so it can never name a path.
 *
 * @param value - Anything that arrived.
 * @returns Whether it is an id.
 * @example
 * ```ts
 * isLinkKeyId("0123456789abcdef"); // true
 * isLinkKeyId("../../etc/passwd"); // false
 * ```
 */
export function isLinkKeyId(value: unknown): value is string {
  return typeof value === "string" && LINK_KEY_ID.test(value);
}

/**
 * Checks the params of a `challenge` notification.
 *
 * @param params - The notification's params as they arrived.
 * @returns The params, or undefined when the nonce is not 32 lower-case hex digits.
 * @example
 * ```ts
 * parseChallengeParams({ nonce: "00112233445566778899aabbccddeeff" })?.nonce; // "00112233445566778899aabbccddeeff"
 * parseChallengeParams({ nonce: "00" }); // undefined
 * ```
 */
export function parseChallengeParams(params: unknown): ChallengeParams | undefined {
  const nonce = memberText(params, "nonce", NONCE);
  return nonce === undefined ? undefined : { nonce };
}

/**
 * Checks the params of a `proof` notification.
 *
 * @param params - The notification's params as they arrived.
 * @returns The params, or undefined when the mac is not 64 lower-case hex digits.
 * @example
 * ```ts
 * parseProofParams({ mac: "ab".repeat(32) })?.mac.length; // 64
 * parseProofParams({ mac: "AB" }); // undefined
 * ```
 */
export function parseProofParams(params: unknown): ProofParams | undefined {
  const mac = memberText(params, "mac", MAC);
  return mac === undefined ? undefined : { mac };
}

/**
 * The text a proof is the HMAC of: the version, the role, the key's id, the socket's nonce and the
 * computer's address, one per line. The phone takes the address it dialled, the hub its own LAN
 * listen text, so a proof made for another computer is worth nothing here.
 *
 * @param id - The key's id.
 * @param nonce - The socket's nonce.
 * @param address - The computer's `host:port`, normalized (`parseAddress`).
 * @returns The text.
 * @example
 * ```ts
 * linkProofText("0123456789abcdef", "00112233445566778899aabbccddeeff", "192.168.1.5:47600").split("\n")[4]; // "192.168.1.5:47600"
 * ```
 */
export function linkProofText(id: string, nonce: string, address: string): string {
  return [PROOF_DOMAIN, PROOF_ROLE, id, nonce, address].join("\n");
}
