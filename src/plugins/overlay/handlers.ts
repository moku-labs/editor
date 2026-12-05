/**
 * @file overlay plugin — hooks: the global `bridge:status` (the bridge is opt-in, so no dependency)
 * and the recorder's per-plugin `recorder:status` (through `depends`). Both store the payload: the
 * next tick shows it. `bridge:status` also runs `state.followLink` (set at start), which opens the
 * card when a pairing code appears over a hidden overlay or a pill (F283). They read no other plugin
 * (the kernel builds hooks before the apis).
 */
import type { OverlayHooks, OverlayState } from "./types";

/**
 * The overlay's hooks factory (`hooks: createHandlers`).
 *
 * @param ctx - Plugin context of the overlay (only its state is read).
 * @param ctx.state - Own state.
 * @returns The hook map.
 */
export function createHandlers(ctx: { readonly state: OverlayState }): OverlayHooks {
  const { state } = ctx;
  return {
    "bridge:status": payload => {
      state.link = payload;
      state.followLink?.();
    },
    "recorder:status": payload => {
      state.rec = payload;
    }
  };
}
