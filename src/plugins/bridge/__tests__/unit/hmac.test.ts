import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bytesOfHex, hmacSha256 } from "../../connection/hmac";

// ─────────────────────────────────────────────────────────────────────────────
// HMAC-SHA256 against RFC 4231 (the digests are the RFC's) and node:crypto.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The bytes of a text in UTF-8.
 *
 * @param text - The text.
 * @returns The bytes.
 */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** The RFC's 131-byte key of cases 6 and 7. */
const LONG_KEY = "aa".repeat(131);

describe("hmacSha256: RFC 4231", () => {
  it.each([
    [
      "1",
      "0b".repeat(20),
      utf8("Hi There"),
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
    ],
    [
      "2",
      "4a656665",
      utf8("what do ya want for nothing?"),
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
    ],
    [
      "3",
      "aa".repeat(20),
      bytesOfHex("dd".repeat(50)),
      "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"
    ],
    [
      "4",
      "0102030405060708090a0b0c0d0e0f10111213141516171819",
      bytesOfHex("cd".repeat(50)),
      "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"
    ],
    [
      "6 (a key longer than a block)",
      LONG_KEY,
      utf8("Test Using Larger Than Block-Size Key - Hash Key First"),
      "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
    ],
    [
      "7 (a long key and a long message)",
      LONG_KEY,
      utf8(
        "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm."
      ),
      "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"
    ]
  ])("case %s", (_name, key, message, mac) => {
    expect(hmacSha256(bytesOfHex(key), message)).toBe(mac);
  });
});

describe("hmacSha256: node:crypto", () => {
  it("agrees at every padding boundary and every key length around a block", () => {
    const bytes = Uint8Array.from({ length: 200 }, (_, index) => (index * 167 + 13) % 256);
    const keys = [0, 1, 31, 32, 63, 64, 65, 130].map(length => bytes.subarray(0, length));
    for (const key of keys) {
      for (let length = 0; length <= 140; length += 1) {
        const message = bytes.subarray(0, length);
        const expected = createHmac("sha256", key).update(message).digest("hex");
        expect(hmacSha256(key, message)).toBe(expected);
      }
    }
  });

  it("agrees on random keys and messages of random lengths", () => {
    for (let round = 0; round < 50; round += 1) {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const length = crypto.getRandomValues(new Uint16Array(1))[0] ?? 0;
      const message = crypto.getRandomValues(new Uint8Array(length % 1500));
      const expected = createHmac("sha256", key).update(message).digest("hex");
      expect(hmacSha256(key, message)).toBe(expected);
    }
  });
});
