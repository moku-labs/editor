/**
 * @file bridge plugin — the link key of a debug build made on the computer with `--editor`: which id
 * the next `pair` names, the one answer to the hub's `challenge`, and the memory of the addresses
 * whose computer refused the key (the phone then goes by its code). The key, its id, the nonce and
 * the mac are never logged or published.
 */
import type { LinkKey } from "../../hub/protocol";
import { LINK_KEY_REFUSED, linkProofText, parseChallengeParams } from "../../hub/protocol";
import type { Json } from "../../registry/protocol";
import { notification } from "../../registry/protocol";
import { sendNow } from "../dispatch/send";
import type { BridgeDeps } from "../types";
import { bytesOfHex, hmacSha256 } from "./hmac";

/** The policy close code of the hub's refusals. */
const POLICY_CLOSE = 1008;

/**
 * The link key to offer at the address dialled: the build's, unless the computer there refused it in
 * this page life.
 *
 * @param deps - The domain deps.
 * @returns The key, or undefined.
 */
export function offeredKey(deps: BridgeDeps): LinkKey | undefined {
  const { state, flags } = deps;
  return state.address === undefined || state.keyRefused.has(state.address)
    ? undefined
    : flags.linkKey;
}

/**
 * The hub's `challenge { nonce }`: answered once, with the mac of the proof text (the address is the
 * one dialled), on a pairing socket whose `pair` carried the key's id. Any other challenge is
 * ignored: the phone makes no mac for a socket that did not offer the key.
 *
 * @param deps - The domain deps.
 * @param params - The notification's params.
 */
export function onChallenge(deps: BridgeDeps, params: Json | undefined): void {
  const { state } = deps;
  const { address } = state;
  const asked = state.phase === "pairing" && state.keyOffered;
  const key = asked ? offeredKey(deps) : undefined;
  const challenge = parseChallengeParams(params);

  // Intent: a challenge nobody asked for (no key offered on this socket, a bad nonce) gets no mac.
  if (address === undefined || key === undefined || challenge === undefined) {
    deps.log.debug("bridge:challenge-ignored", { phase: state.phase });
    return;
  }

  // Intent: one answer per socket; the proof is over the address dialled, which the hub compares
  // with its own LAN text.
  state.keyOffered = false;
  const text = linkProofText(key.id, challenge.nonce, address);
  const mac = hmacSha256(bytesOfHex(key.key), new TextEncoder().encode(text));
  sendNow(deps, notification("editor", "proof", { mac }));
}

/**
 * Remembers a 1008 `link key refused` close: the next `pair` at this address carries no key, so the
 * person is asked for the code. Any other close changes nothing.
 *
 * @param deps - The domain deps.
 * @param code - The close code.
 * @param reason - The close reason.
 */
export function noteKeyRefused(deps: BridgeDeps, code: number, reason: string): void {
  const { state, log } = deps;
  if (code !== POLICY_CLOSE || reason !== LINK_KEY_REFUSED || state.address === undefined) return;

  state.keyRefused.add(state.address);
  log.info("bridge:link-key-refused", { address: state.address });
}
