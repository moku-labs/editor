// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorCode, type Manifest } from "../../../registry/protocol";
import { gameCommandItems, watchGameCommands } from "../../game-commands";
import { createCtx, manifestOf, type TestCtx } from "../helpers";

// ─────────────────────────────────────────────────────────────────────────────
// F307 a: the palette lists the game's own commands (its .dev modules)
// ─────────────────────────────────────────────────────────────────────────────

/** A dev build: editor commands, engine doors and two commands of the game's .dev modules. */
const DEV: Manifest = {
  ...manifestOf([
    ["editor.capture", "read"],
    ["game.pause", "cosmetic"]
  ]),
  commands: [
    { id: "editor.capture", title: "Capture", input: {}, effect: "read" },
    { id: "game.pause", title: "Pause", input: {}, effect: "cosmetic" },
    { id: "daily.nextDay", title: "Next day", input: {}, effect: "cheat" },
    {
      id: "board.giveEnergy",
      title: "Give energy",
      input: { amount: "number", note: "string?" },
      effect: "cheat"
    },
    {
      id: "pact.skip",
      title: "Skip",
      input: {},
      effect: "cheat",
      allowed: false,
      reason: "dev-only"
    }
  ]
};

let ctx: TestCtx;

beforeEach(() => {
  ctx = createCtx();
  ctx.link.manifestValue = DEV;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("gameCommandItems", () => {
  it("one Commands item per game command, never the editor's or the engine's own", () => {
    const items = gameCommandItems(ctx, DEV);
    expect(items.map(item => item.id)).toEqual([
      "game:command:daily.nextDay",
      "game:command:board.giveEnergy",
      "game:command:pact.skip"
    ]);
    expect(items[0]).toMatchObject({ group: "Commands", label: "Next day", hint: "daily.nextDay" });
  });

  it("a command without input runs at once with {} and says so", async () => {
    const item = gameCommandItems(ctx, DEV)[0];
    item?.run();
    await vi.waitFor(() =>
      expect(ctx.panels.run).toHaveBeenCalledWith("daily.nextDay", expect.anything())
    );
    expect(ctx.panels.run.mock.calls[0]?.[1]).toEqual({});
    await vi.waitFor(() => expect(ctx.workspace.toast).toHaveBeenCalledWith("✓ Next day"));
  });

  it("a command with input asks for it as JSON, prefilled with the required fields", async () => {
    const prompt = vi.fn(() => '{ "amount": 50 }');
    vi.stubGlobal("prompt", prompt);
    gameCommandItems(ctx, DEV)[1]?.run();
    await vi.waitFor(() =>
      expect(ctx.panels.run).toHaveBeenCalledWith("board.giveEnergy", { amount: 50 })
    );
    expect(prompt).toHaveBeenCalledWith(
      expect.stringContaining("amount: number, note?: string"),
      '{"amount":0}'
    );
  });

  it("a cancelled prompt runs nothing; input that is not a JSON object is toasted", async () => {
    // window.prompt answers null when the person cancels.
    // eslint-disable-next-line unicorn/no-null -- the DOM API answers null
    vi.stubGlobal("prompt", () => null);
    gameCommandItems(ctx, DEV)[1]?.run();
    vi.stubGlobal("prompt", () => "[1]");
    gameCommandItems(ctx, DEV)[1]?.run();
    await vi.waitFor(() =>
      expect(ctx.workspace.toast).toHaveBeenCalledWith(
        "Give energy failed · The input is not a JSON object."
      )
    );
    expect(ctx.panels.run).not.toHaveBeenCalled();
  });

  it("a refused run is toasted with the game's reason", async () => {
    ctx.panels.answers.set("daily.nextDay", {
      code: errorCode.commandFailed,
      message: "[game] no day left"
    });
    gameCommandItems(ctx, DEV)[0]?.run();
    await vi.waitFor(() =>
      expect(ctx.workspace.toast).toHaveBeenCalledWith("Next day failed · [game] no day left")
    );
  });

  it("a command this build refuses is dimmed with the reason", () => {
    const item = gameCommandItems(ctx, DEV)[2];
    expect(item?.disabled?.()).toBe("This build refuses it: dev-only");
    expect(gameCommandItems(ctx, DEV)[0]?.disabled?.()).toBe(false);
  });
});

describe("watchGameCommands", () => {
  it("follows the manifest: items come with a game and go with it", () => {
    const stop = watchGameCommands(ctx);
    const ids = (): string[] =>
      ctx.workspace.items.filter(item => item.id.startsWith("game:command:")).map(item => item.id);
    expect(ids()).toHaveLength(3);

    for (const listener of ctx.link.manifestListeners) listener(undefined);
    expect(ids()).toEqual([]);

    for (const listener of ctx.link.manifestListeners) listener(DEV);
    expect(ids()).toHaveLength(3);

    stop();
    expect(ids()).toEqual([]);
    expect(ctx.link.manifestListeners.size).toBe(0);
  });
});
