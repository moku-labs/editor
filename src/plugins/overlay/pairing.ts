/**
 * @file overlay plugin — the pairing code is always on screen (F283): a code that appears while the
 * overlay is hidden or a pill opens the card on the Link tab; when the code goes, the window comes
 * back to the mode and tab it had, unless the person moved it meanwhile. A card that already shows
 * stays where it is (spec 08: the person may be on another tab on purpose).
 */
import { setMode } from "./modes";
import type { OverlayCtx } from "./types";

/**
 * Follows the pairing code of the last `bridge:status`. Called after each one once the overlay
 * started, and once at start for a code that came before it.
 *
 * @param octx - Domain context.
 * @example
 * ```ts
 * octx.state.link = { status: { kind: "connecting" }, link: { mode: "connecting", address: "192.168.1.5:47600", pairing: { code: "4821" } } };
 * followPairing(octx); // a hidden overlay now shows the card on the Link tab with 4821
 * ```
 */
export function followPairing(octx: OverlayCtx): void {
  const { state } = octx;
  const code = state.link?.link?.pairing?.code;
  const from = state.pairingFrom;

  // A code: open the card on the Link tab over a hidden overlay or a pill, once per pairing.
  if (code !== undefined) {
    if (from !== undefined || state.mode === "card") return;
    state.pairingFrom = { mode: state.mode, tab: state.tab };
    setMode(octx, "card", "link");
    return;
  }

  // No code: give the window back when the code opened it and it is still where the code put it.
  if (from === undefined) return;
  state.pairingFrom = undefined;
  if (state.mode === "card" && state.tab === "link") setMode(octx, from.mode, from.tab);
}
