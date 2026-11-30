/**
 * @file bridge plugin — the remembered links in `localStorage["moku-editor:link"]`: read (v1 only,
 * every entry checked), write (a throwing store keeps the links in memory), remember a pairing
 * (at most MAX_REMEMBERED addresses, the oldest dropped) and forget one. Tokens are never logged.
 */
import { parseAddress } from "../../hub/protocol";
import type { BridgeDeps, RememberedLink, RememberedLinks } from "../types";
import { MAX_REMEMBERED, PAIRING_STORE_KEY } from "../types";

/**
 * Nothing remembered (a fresh object each time: the links are mutated in place).
 *
 * @returns The empty links.
 * @example
 * ```ts
 * emptyRemembered(); // { v: 1, last: undefined, links: {} }
 * ```
 */
export function emptyRemembered(): RememberedLinks {
  return { v: 1, last: undefined, links: {} };
}

/**
 * The normalized address of a stored key, or undefined.
 *
 * @param value - A stored value.
 * @returns The address text.
 * @example
 * ```ts
 * addressOf(" 192.168.1.5:47600 "); // "192.168.1.5:47600"
 * ```
 */
function addressOf(value: unknown): string | undefined {
  return typeof value === "string" ? parseAddress(value)?.text : undefined;
}

/**
 * A stored link: a device id and a token, both non-empty strings.
 *
 * @param value - A stored value.
 * @returns The link, or undefined.
 * @example
 * ```ts
 * linkOf({ device: "d-7f3a", token: "t1" }); // { device: "d-7f3a", token: "t1" }
 * ```
 */
function linkOf(value: unknown): RememberedLink | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("device" in value) || !("token" in value)) return undefined;
  const { device, token } = value;
  return typeof device === "string" && device !== "" && typeof token === "string" && token !== ""
    ? { device, token }
    : undefined;
}

/**
 * Reads the stored text: `v: 1`, a valid last address, and the links whose address and
 * credentials are valid, the newest MAX_REMEMBERED. `last` counts only when it was stored under
 * this page's baked address (`build`, written by `writeRemembered`): a debug build's own address
 * beats a `last` of another build, or one stored before `build` existed (F256: iOS keeps app data
 * across a reinstall, and an old 127.0.0.1:47600 beat a new LAN address).
 *
 * @param text - The stored JSON text; null or undefined when there is none.
 * @param build - The page's `__MOKU_GAME_EDITOR__`; undefined without one.
 * @returns The links; nothing remembered for anything else.
 * @example
 * ```ts
 * parseRemembered('{"v":2,"last":"192.168.1.5:47600","links":{}}', undefined); // { v: 1, last: undefined, links: {} }
 * parseRemembered('{"v":1,"last":"127.0.0.1:47600","links":{}}', "192.168.2.223:47600"); // last undefined: another build's
 * ```
 */
function parseRemembered(
  text: string | null | undefined,
  build: string | undefined
): RememberedLinks {
  const remembered = emptyRemembered();
  if (typeof text !== "string") return remembered;
  const stored: unknown = JSON.parse(text);
  if (typeof stored !== "object" || stored === null) return remembered;
  if (Reflect.get(stored, "v") !== 1) return remembered;

  if (Reflect.get(stored, "build") === build)
    remembered.last = addressOf(Reflect.get(stored, "last"));
  const links = "links" in stored && typeof stored.links === "object" ? stored.links : undefined;
  for (const [key, value] of Object.entries(links ?? {})) {
    const address = addressOf(key);
    const link = linkOf(value);
    if (address !== undefined && link !== undefined) remembered.links[address] = link;
  }
  return capped(remembered);
}

/**
 * The links with at most MAX_REMEMBERED addresses: the oldest (first inserted) are dropped.
 *
 * @param remembered - The links.
 * @returns The same object, trimmed.
 * @example
 * ```ts
 * Object.keys(capped(fiveLinks).links).length; // 4
 * ```
 */
function capped(remembered: RememberedLinks): RememberedLinks {
  const addresses = Object.keys(remembered.links);
  for (const address of addresses.slice(0, Math.max(addresses.length - MAX_REMEMBERED, 0))) {
    Reflect.deleteProperty(remembered.links, address);
  }
  return remembered;
}

/**
 * Reads the remembered links from the page's localStorage. A missing store or another version:
 * nothing remembered; a `last` of another build is dropped (see parseRemembered). A throw (storage
 * off, a broken text) is logged at debug.
 *
 * @param deps - The link storage, the log and the page flags (the baked address).
 * @returns The links.
 */
export function readRemembered(
  deps: Pick<BridgeDeps, "linkStorage" | "log" | "flags">
): RememberedLinks {
  try {
    return parseRemembered(deps.linkStorage?.getItem(PAIRING_STORE_KEY), deps.flags.editor);
  } catch {
    deps.log.debug("bridge:storage-failed", { step: "read" });
    return emptyRemembered();
  }
}

/**
 * Writes the remembered links of the state; a throwing store keeps them in memory for the page's
 * life and logs at debug (never the links). `build` is the page's baked address, so the next
 * launch knows which build chose `last` (F256).
 *
 * @param deps - The state, the link storage, the log and the page flags (the baked address).
 */
export function writeRemembered(
  deps: Pick<BridgeDeps, "state" | "linkStorage" | "log" | "flags">
): void {
  try {
    const text = JSON.stringify({ ...deps.state.remembered, build: deps.flags.editor });
    deps.linkStorage?.setItem(PAIRING_STORE_KEY, text);
  } catch {
    deps.log.debug("bridge:storage-failed", { step: "write" });
  }
}

/**
 * The links after a pairing: the address's credentials as the newest entry, the address as the
 * last one, at most MAX_REMEMBERED addresses.
 *
 * @param remembered - The links before.
 * @param address - The normalized address.
 * @param link - The device id and token from `paired`.
 * @returns New links.
 * @example
 * ```ts
 * rememberLink({ v: 1, last: undefined, links: {} }, "192.168.1.5:47600", { device: "d-7f3a", token: "t1" }).last;
 * // "192.168.1.5:47600"
 * ```
 */
export function rememberLink(
  remembered: RememberedLinks,
  address: string,
  link: RememberedLink
): RememberedLinks {
  const links = { ...remembered.links };
  Reflect.deleteProperty(links, address);
  links[address] = link;
  return capped({ v: 1, last: address, links });
}

/**
 * The links with an address as the last one (chosen on the device, or linked at), the credentials
 * unchanged.
 *
 * @param remembered - The links before.
 * @param address - The normalized address.
 * @returns New links.
 * @example
 * ```ts
 * rememberLast({ v: 1, last: "192.168.1.5:47600", links: {} }, "127.0.0.1:47600").last; // "127.0.0.1:47600"
 * ```
 */
export function rememberLast(remembered: RememberedLinks, address: string): RememberedLinks {
  return { ...remembered, last: address };
}

/**
 * The links without an address's credentials (the hub closed them 4401 `unpaired`).
 *
 * @param remembered - The links before.
 * @param address - The normalized address.
 * @returns New links; `last` unchanged.
 * @example
 * ```ts
 * forgetLink({ v: 1, last: "192.168.1.5:47600", links: { "192.168.1.5:47600": { device: "d-7f3a", token: "t1" } } }, "192.168.1.5:47600").links;
 * // {}
 * ```
 */
export function forgetLink(remembered: RememberedLinks, address: string): RememberedLinks {
  const links = { ...remembered.links };
  Reflect.deleteProperty(links, address);
  return { v: 1, last: remembered.last, links };
}
