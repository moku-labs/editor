/**
 * @file bridge plugin — HMAC-SHA256 (RFC 2104, FIPS 180-4), pure and synchronous. A page's own
 * `crypto.subtle` is asynchronous and there only in a secure context (WKWebView on macOS offers it at
 * `tauri://`, iOS is not checked); the link-key proof must not depend on it. It hashes a few hundred
 * bytes once per pairing: written to be read, not to be fast.
 */

/** The block of SHA-256, in bytes. */
const BLOCK_BYTES = 64;

/** The words of one block's schedule, one per round. */
const ROUNDS = 64;

/** The bytes of a word. */
const WORD_BYTES = 4;

/** The bytes of the message length at the end of the padding. */
const LENGTH_BYTES = 8;

/** The bit after the message. */
const END_MARK = 0x80;

/** The byte the inner hash's key block is mixed with. */
const INNER_PAD = 0x36;

/** The byte the outer hash's key block is mixed with. */
const OUTER_PAD = 0x5c;

/** The eight words of the hash state. */
type HashState = readonly [number, number, number, number, number, number, number, number];

/** The first state: the fractions of the square roots of the first 8 primes (FIPS 180-4 5.3.3). */
const INITIAL: HashState = [
  0x6a_09_e6_67, 0xbb_67_ae_85, 0x3c_6e_f3_72, 0xa5_4f_f5_3a, 0x51_0e_52_7f, 0x9b_05_68_8c,
  0x1f_83_d9_ab, 0x5b_e0_cd_19
];

/** The round words: the fractions of the cube roots of the first 64 primes (FIPS 180-4 4.2.2). */
const ROUND_WORDS: readonly number[] = [
  0x42_8a_2f_98, 0x71_37_44_91, 0xb5_c0_fb_cf, 0xe9_b5_db_a5, 0x39_56_c2_5b, 0x59_f1_11_f1,
  0x92_3f_82_a4, 0xab_1c_5e_d5, 0xd8_07_aa_98, 0x12_83_5b_01, 0x24_31_85_be, 0x55_0c_7d_c3,
  0x72_be_5d_74, 0x80_de_b1_fe, 0x9b_dc_06_a7, 0xc1_9b_f1_74, 0xe4_9b_69_c1, 0xef_be_47_86,
  0x0f_c1_9d_c6, 0x24_0c_a1_cc, 0x2d_e9_2c_6f, 0x4a_74_84_aa, 0x5c_b0_a9_dc, 0x76_f9_88_da,
  0x98_3e_51_52, 0xa8_31_c6_6d, 0xb0_03_27_c8, 0xbf_59_7f_c7, 0xc6_e0_0b_f3, 0xd5_a7_91_47,
  0x06_ca_63_51, 0x14_29_29_67, 0x27_b7_0a_85, 0x2e_1b_21_38, 0x4d_2c_6d_fc, 0x53_38_0d_13,
  0x65_0a_73_54, 0x76_6a_0a_bb, 0x81_c2_c9_2e, 0x92_72_2c_85, 0xa2_bf_e8_a1, 0xa8_1a_66_4b,
  0xc2_4b_8b_70, 0xc7_6c_51_a3, 0xd1_92_e8_19, 0xd6_99_06_24, 0xf4_0e_35_85, 0x10_6a_a0_70,
  0x19_a4_c1_16, 0x1e_37_6c_08, 0x27_48_77_4c, 0x34_b0_bc_b5, 0x39_1c_0c_b3, 0x4e_d8_aa_4a,
  0x5b_9c_ca_4f, 0x68_2e_6f_f3, 0x74_8f_82_ee, 0x78_a5_63_6f, 0x84_c8_78_14, 0x8c_c7_02_08,
  0x90_be_ff_fa, 0xa4_50_6c_eb, 0xbe_f9_a3_f7, 0xc6_71_78_f2
];

/**
 * A 32-bit word turned right (a rotation: the bits that leave on the right come back on the left),
 * the step SHA-256 mixes its words with.
 *
 * @param word - The word.
 * @param bits - How far.
 * @returns The turned word (its sign is of no matter: every sum is cut to 32 bits).
 * @example
 * ```ts
 * turned(1, 1) >>> 0; // 2147483648
 * ```
 */
function turned(word: number, bits: number): number {
  return (word >>> bits) | (word << (32 - bits));
}

/**
 * A message padded to whole blocks: the bytes, a 1 bit, zeros, the length in bits.
 *
 * @param bytes - The message.
 * @returns The padded message.
 * @example
 * ```ts
 * padded(new Uint8Array(0)).byteLength; // 64
 * ```
 */
function padded(bytes: Uint8Array): DataView {
  const blocks = Math.ceil((bytes.length + 1 + LENGTH_BYTES) / BLOCK_BYTES);
  const whole = new Uint8Array(blocks * BLOCK_BYTES);
  whole.set(bytes);
  whole[bytes.length] = END_MARK;

  // The low 32 bits of the length are enough: the messages here are far below 512 MiB.
  const view = new DataView(whole.buffer);
  view.setUint32(whole.length - WORD_BYTES, bytes.length * 8);
  return view;
}

/**
 * The 64 schedule words of one block: the 16 words of the block itself, stretched by mixing earlier
 * words into 48 more, so that each round of `compressed` has a word of its own (FIPS 180-4 6.2.2).
 *
 * @param message - The padded message.
 * @param offset - Where the block starts.
 * @returns The words, big-endian.
 */
function scheduleOf(message: DataView, offset: number): DataView {
  const words = new DataView(new ArrayBuffer(ROUNDS * WORD_BYTES));

  // The first 16 words are the block as it is.
  for (let at = 0; at < BLOCK_BYTES; at += WORD_BYTES) {
    words.setUint32(at, message.getUint32(offset + at));
  }

  // The other 48 mix the words 2, 7, 15 and 16 places back (the sums are cut to 32 bits on store).
  for (let round = BLOCK_BYTES / WORD_BYTES; round < ROUNDS; round += 1) {
    const at = round * WORD_BYTES;
    const near = words.getUint32(at - 2 * WORD_BYTES);
    const far = words.getUint32(at - 15 * WORD_BYTES);
    const mixedNear = turned(near, 17) ^ turned(near, 19) ^ (near >>> 10);
    const mixedFar = turned(far, 7) ^ turned(far, 18) ^ (far >>> 3);
    const base = words.getUint32(at - 16 * WORD_BYTES) + words.getUint32(at - 7 * WORD_BYTES);
    words.setUint32(at, base + mixedNear + mixedFar);
  }
  return words;
}

/**
 * The state after one block: the 64 rounds that fold the block's schedule into the running hash
 * (FIPS 180-4 6.2.2). Chained over every block, it ends as the digest.
 *
 * @param state - The state before it.
 * @param words - The block's schedule.
 * @returns The state after it.
 */
function compressed(state: HashState, words: DataView): HashState {
  // The working variables start as the state; each round shifts them along and mixes two of them.
  // eslint-disable-next-line unicorn/prevent-abbreviations -- the working variables of FIPS 180-4
  let [a, b, c, d, e, f, g, h] = state;
  for (const [round, constant] of ROUND_WORDS.entries()) {
    // The round's two mixes: `first` feeds e and a, `majority` feeds a.
    const choice = (e & f) ^ (~e & g);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const mixedE = turned(e, 6) ^ turned(e, 11) ^ turned(e, 25);
    const mixedA = turned(a, 2) ^ turned(a, 13) ^ turned(a, 22);
    const first = h + mixedE + choice + constant + words.getUint32(round * WORD_BYTES);

    // Shift every variable one place along, and make the two new ones (e and a).
    h = g;
    g = f;
    f = e;
    e = (d + first) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (first + mixedA + majority) >>> 0;
  }

  // Add the result to the state it started from: this is what chains one block to the next.
  return [
    (state[0] + a) >>> 0,
    (state[1] + b) >>> 0,
    (state[2] + c) >>> 0,
    (state[3] + d) >>> 0,
    (state[4] + e) >>> 0,
    (state[5] + f) >>> 0,
    (state[6] + g) >>> 0,
    (state[7] + h) >>> 0
  ];
}

/**
 * SHA-256: the hash HMAC is built on, here to shorten a key longer than a block and to make the
 * inner and the outer digest.
 *
 * @param bytes - The message.
 * @returns The 32 digest bytes.
 * @example
 * ```ts
 * sha256(new Uint8Array(0))[0]; // 0xe3
 * ```
 */
function sha256(bytes: Uint8Array): Uint8Array {
  const message = padded(bytes);
  let state = INITIAL;
  for (let offset = 0; offset < message.byteLength; offset += BLOCK_BYTES) {
    state = compressed(state, scheduleOf(message, offset));
  }

  const digest = new DataView(new ArrayBuffer(state.length * WORD_BYTES));
  for (const [index, word] of state.entries()) digest.setUint32(index * WORD_BYTES, word);
  return new Uint8Array(digest.buffer);
}

/**
 * Two byte strings one after the other.
 *
 * @param left - The first.
 * @param right - The second.
 * @returns A fresh array.
 * @example
 * ```ts
 * joined(Uint8Array.of(1), Uint8Array.of(2)); // Uint8Array [1, 2]
 * ```
 */
function joined(left: Uint8Array, right: Uint8Array): Uint8Array {
  const both = new Uint8Array(left.length + right.length);
  both.set(left);
  both.set(right, left.length);
  return both;
}

/**
 * The bytes of a hex text (two digits per byte).
 *
 * @param hex - Hex digits, an even count.
 * @returns The bytes.
 * @example
 * ```ts
 * bytesOfHex("00ff"); // Uint8Array [0, 255]
 * ```
 */
export function bytesOfHex(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) =>
    Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  );
}

/**
 * HMAC-SHA256: the mac the phone answers the hub's challenge with, proving it holds the link key
 * without sending it.
 *
 * @param key - The key, of any length (one longer than a block is hashed first, RFC 2104).
 * @param message - The message.
 * @returns The mac in lower-case hex, 64 digits.
 * @example
 * ```ts
 * // RFC 4231 test case 2.
 * const bytes = (text: string) => new TextEncoder().encode(text);
 * hmacSha256(bytes("Jefe"), bytes("what do ya want for nothing?")).slice(0, 8); // "5bdcc146"
 * ```
 */
export function hmacSha256(key: Uint8Array, message: Uint8Array): string {
  const block = new Uint8Array(BLOCK_BYTES);
  block.set(key.length > BLOCK_BYTES ? sha256(key) : key);

  const inner = sha256(
    joined(
      block.map(byte => byte ^ INNER_PAD),
      message
    )
  );
  const outer = sha256(
    joined(
      block.map(byte => byte ^ OUTER_PAD),
      inner
    )
  );
  return [...outer].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
