import { describe, expect, it } from "vitest";
import {
  isLinkKeyId,
  linkProofText,
  parseChallengeParams,
  parseLinkKey,
  parsePairParams,
  parseProofParams
} from "../../protocol";
import { KEY, KEY_ID } from "../link-key-helpers";

// ─────────────────────────────────────────────────────────────────────────────
// The link-key wire formats: a contract with the engine (the global) and between
// the hub and the bridge (challenge, proof, the proof text). Literals on purpose.
// ─────────────────────────────────────────────────────────────────────────────

describe("parseLinkKey", () => {
  it("reads <id>.<key>", () => {
    expect(parseLinkKey(`${KEY_ID}.${KEY}`)).toEqual({ id: KEY_ID, key: KEY });
  });

  it.each([
    ["no global", undefined],
    ["a number", 5],
    ["an empty text", ""],
    ["upper case", `${KEY_ID}.${"AB".repeat(32)}`],
    ["a short key", `${KEY_ID}.${KEY.slice(2)}`],
    ["a long id", `0${KEY_ID}.${KEY}`],
    ["a trailing newline", `${KEY_ID}.${KEY}\n`],
    ["no dot", `${KEY_ID}${KEY}`]
  ])("reads %s as none", (_name, text) => {
    expect(parseLinkKey(text)).toBeUndefined();
  });
});

describe("isLinkKeyId", () => {
  it("takes 16 lower-case hex digits only, so an id never names another path", () => {
    expect(isLinkKeyId(KEY_ID)).toBe(true);
    for (const value of [
      "../../etc/passwd",
      `../${KEY_ID.slice(3)}`,
      "0123456789ABCDEF",
      `${KEY_ID}\n`,
      `${KEY_ID}0`,
      "",
      7,
      undefined
    ]) {
      expect(isLinkKeyId(value)).toBe(false);
    }
  });
});

describe("the challenge and the proof", () => {
  it("takes a nonce of exactly 32 lower-case hex digits", () => {
    const nonce = "0f".repeat(16);
    expect(parseChallengeParams({ nonce })).toEqual({ nonce });
    for (const bad of [nonce.slice(1), `${nonce}0`, nonce.toUpperCase(), 1]) {
      expect(parseChallengeParams({ nonce: bad })).toBeUndefined();
    }
    for (const params of [undefined, "text", [], {}]) {
      expect(parseChallengeParams(params)).toBeUndefined();
    }
  });

  it("takes a mac of exactly 64 lower-case hex digits", () => {
    const mac = "0f".repeat(32);
    expect(parseProofParams({ mac })).toEqual({ mac });
    for (const bad of [mac.slice(1), `${mac}0`, mac.toUpperCase(), undefined]) {
      expect(parseProofParams({ mac: bad })).toBeUndefined();
    }
  });

  it("proves the version, the role, the id, the nonce and the address, one per line", () => {
    expect(linkProofText(KEY_ID, "ff".repeat(16), "192.168.1.5:47600")).toBe(
      `moku-editor/link-key/v1\nphone\n${KEY_ID}\n${"ff".repeat(16)}\n192.168.1.5:47600`
    );
  });
});

describe("parsePairParams: the key", () => {
  it("keeps a valid id", () => {
    expect(parsePairParams({ code: "4821", device: {}, key: KEY_ID })).toEqual({
      code: "4821",
      device: {},
      key: KEY_ID
    });
  });

  it("drops a malformed one and keeps the pair (bug: a newer phone struck for its key)", () => {
    for (const key of ["../x", KEY_ID.toUpperCase(), 5, true, [KEY_ID]]) {
      expect(parsePairParams({ code: "4821", device: {}, key })).toEqual({
        code: "4821",
        device: {}
      });
    }
  });
});
