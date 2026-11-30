import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adoptLinkedAddress } from "../../connection/device";
import { readRemembered } from "../../connection/pairing-store";
import { startWith } from "../../lifecycle";
import { DEFAULT_DEVICE_ADDRESS, PAIRING_STORE_KEY } from "../../types";
import type { TestDeps } from "../helpers";
import { createDeps, PAGE_FLAGS } from "../helpers";

// ─────────────────────────────────────────────────────────────────────────────
// F256: a debug build's baked address beats a remembered `last` that was not
// chosen under it. iOS keeps app data across a reinstall, so the `last` of an
// earlier build (127.0.0.1:47600) beat the new baked LAN address, and the iPhone
// dialled only 127.0.0.1. Every write now stores `build` (the baked address) next
// to `last`; a read keeps `last` only under the same build.
// ─────────────────────────────────────────────────────────────────────────────

/** The LAN address the new build baked (`--editor`). */
const BAKED = "192.168.2.223:47600";

/** Another build's baked address. */
const OLDER_BUILD = "192.168.1.20:47600";

/** The address the person typed on the overlay under the new build. */
const TYPED = "10.0.0.7:47600";

/** A native page: the iOS WebView. */
const NATIVE_PAGE = "tauri://localhost/index.html";

/**
 * Deps of the iOS debug build that baked BAKED, with a stored text.
 *
 * @param stored - What localStorage holds.
 * @returns The deps.
 */
function iphoneWith(stored: object): TestDeps {
  const deps = createDeps({
    flags: { ...PAGE_FLAGS, editor: BAKED },
    page: { href: NATIVE_PAGE, document: new EventTarget(), window: undefined }
  });
  deps.linkStorage.setItem(PAIRING_STORE_KEY, JSON.stringify(stored));
  return deps;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a baked address against a remembered last (F256)", () => {
  it("a last stored before the build stamp (127.0.0.1 of an earlier install) is dropped", () => {
    const deps = iphoneWith({ v: 1, last: DEFAULT_DEVICE_ADDRESS, links: {} });

    expect(readRemembered(deps).last).toBeUndefined();
  });

  it("a last chosen under another build's address is dropped", () => {
    const deps = iphoneWith({ v: 1, last: DEFAULT_DEVICE_ADDRESS, build: OLDER_BUILD, links: {} });

    expect(readRemembered(deps).last).toBeUndefined();
  });

  it("a last chosen under this build's address still wins: the person typed it after the build", () => {
    const deps = iphoneWith({ v: 1, last: TYPED, build: BAKED, links: {} });
    startWith(deps);

    expect(deps.state.address).toBe(TYPED);
  });

  it("the iPhone with an old 127.0.0.1 dials its baked address first, and a link stores last with this build", () => {
    const deps = iphoneWith({ v: 1, last: DEFAULT_DEVICE_ADDRESS, links: {} });
    startWith(deps);
    expect(deps.state.address).toBe(BAKED);
    expect(deps.state.candidates[0]).toBe(BAKED);

    adoptLinkedAddress(deps);
    const written: unknown = JSON.parse(deps.linkStorage.getItem(PAIRING_STORE_KEY) ?? "{}");
    expect(written).toMatchObject({ v: 1, last: BAKED, build: BAKED });
  });
});
