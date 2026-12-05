// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandlers } from "../../handlers";
import { closeOverlay, openOverlay, setMode, setTab } from "../../modes";
import type { LinkPayload } from "../../types";
import { bracketMonitor, createOctx, pluginCtxOf, started, stopped } from "../helpers";

/** A bridge:status while the phone asks for the code. */
const ASKING: LinkPayload = {
  status: { kind: "connecting" },
  link: { mode: "connecting", address: "192.168.1.5:47600", pairing: { code: "4821" } }
};

/** The bridge:status after the computer took the code. */
const LINKED: LinkPayload = {
  status: { kind: "live", frame: 12 },
  link: { mode: "lan", address: "192.168.1.5:47600" }
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__MOKU_GAME_OVERLAY__");
});

describe("createHandlers", () => {
  it("a recorder:status between ticks renders at once (it is stored, the next tick shows it)", () => {
    const octx = started(createOctx());
    const monitor = bracketMonitor();
    octx.perf.monitorValue = monitor;
    openOverlay(octx);
    const before = monitor.calls.length;
    const hooks = createHandlers(pluginCtxOf(octx));
    hooks["recorder:status"]({ state: "recording", lines: 10, bytes: 400, sent: 0, pending: 10 });
    hooks["bridge:status"]({ status: { kind: "live", frame: 12 }, session: "s-7f3a" });
    expect(octx.state.rec).toEqual({
      state: "recording",
      lines: 10,
      bytes: 400,
      sent: 0,
      pending: 10
    });
    expect(octx.state.link).toEqual({ status: { kind: "live", frame: 12 }, session: "s-7f3a" });
    expect(monitor.calls).toHaveLength(before);
    stopped(octx);
  });

  it("a pairing code that appears while another tab shows moves nothing", () => {
    const octx = started(createOctx());
    openOverlay(octx);
    setTab(octx, "record");
    createHandlers(pluginCtxOf(octx))["bridge:status"]({
      status: { kind: "connecting" },
      link: { mode: "connecting", address: "192.168.1.5:47600", pairing: { code: "4821" } }
    });
    expect(octx.state.tab).toBe("record");
    stopped(octx);
  });

  it("a pairing code over a hidden overlay opens the card on the Link tab (F283)", () => {
    const octx = started(createOctx(), true);
    createHandlers(pluginCtxOf(octx))["bridge:status"](ASKING);
    expect([octx.state.mode, octx.state.tab]).toEqual(["card", "link"]);
    expect(octx.state.root?.querySelector("[data-pairing]")?.textContent).toContain("4821");
    stopped(octx);
  });

  it("a pairing code over the pill opens the card, and the pill comes back once linked", () => {
    const octx = started(createOctx());
    setMode(octx, "pill", "record");
    const hooks = createHandlers(pluginCtxOf(octx));
    hooks["bridge:status"](ASKING);
    expect([octx.state.mode, octx.state.tab]).toEqual(["card", "link"]);
    hooks["bridge:status"](ASKING);
    hooks["bridge:status"](LINKED);
    expect([octx.state.mode, octx.state.tab]).toEqual(["pill", "record"]);
    stopped(octx);
  });

  it("a window the person moved while pairing stays where they put it", () => {
    const octx = started(createOctx());
    const hooks = createHandlers(pluginCtxOf(octx));
    hooks["bridge:status"](ASKING);
    setTab(octx, "frames");
    hooks["bridge:status"](LINKED);
    expect([octx.state.mode, octx.state.tab]).toEqual(["card", "frames"]);
    closeOverlay(octx);
    hooks["bridge:status"](ASKING);
    expect([octx.state.mode, octx.state.tab]).toEqual(["card", "link"]);
    stopped(octx);
  });

  it("a pairing code that came before start shows at start", () => {
    const octx = createOctx();
    createHandlers(pluginCtxOf(octx))["bridge:status"](ASKING);
    expect(octx.state.mode).toBe("hidden");
    started(octx);
    expect([octx.state.mode, octx.state.tab]).toEqual(["card", "link"]);
    stopped(octx);
  });

  it("a reload while the code shows starts with the window the person had, not the card", () => {
    const octx = started(createOctx());
    setMode(octx, "pill", "record");
    createHandlers(pluginCtxOf(octx))["bridge:status"](ASKING);
    stopped(octx);
    const next = started(createOctx());
    expect([next.state.mode, next.state.tab]).toEqual(["pill", "record"]);
    stopped(next);
  });

  it("a pill the person chose while the code shows stays a pill on the next status", () => {
    const octx = started(createOctx());
    const hooks = createHandlers(pluginCtxOf(octx));
    hooks["bridge:status"](ASKING);
    setMode(octx, "pill");
    hooks["bridge:status"](ASKING);
    expect(octx.state.mode).toBe("pill");
    stopped(octx);
  });
});
