// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { errorCode } from "../../../registry/protocol";
import { paletteItems } from "../../palette";
import { loadSave, NO_SAVE_GAME_TEXT, NO_SAVE_IMPORT_TEXT, pickFile } from "../../save";
import { createCtx, manifestOf, type TestCtx } from "../helpers";

/** A save as game.saveExport writes it. */
const SAVE = { player: { level: 35 }, session: {}, rng: { seed: 42, streams: {} } };

/** The commands of a dev build that can take a save. */
const WITH_IMPORT = manifestOf([
  ["editor.capture", "read"],
  ["game.saveImport", "cheat"]
]);

let ctx: TestCtx;

/**
 * A picker that hands over one file.
 *
 * @param text - The file text.
 * @param name - The file name.
 * @returns The picker.
 */
function picking(text: string, name = "boost-x4.json"): () => Promise<File | undefined> {
  return () => Promise.resolve(new File([text], name, { type: "application/json" }));
}

beforeEach(() => {
  ctx = createCtx();
  ctx.link.manifestValue = WITH_IMPORT;
});

describe("loadSave", () => {
  it("sends the picked file to the game as game.saveImport { save } and says so", async () => {
    expect(await loadSave(ctx, picking(JSON.stringify(SAVE)))).toBe(true);
    expect(ctx.panels.run).toHaveBeenCalledWith("game.saveImport", { save: SAVE });
    expect(ctx.workspace.toast).toHaveBeenCalledWith("✓ Save loaded · boost-x4.json");
  });

  it("without a game that has game.saveImport it says why and opens no picker", async () => {
    ctx.link.manifestValue = manifestOf();
    let asked = false;
    const pick = (): Promise<File | undefined> => {
      asked = true;
      return Promise.resolve(undefined);
    };
    expect(await loadSave(ctx, pick)).toBe(false);
    expect(asked).toBe(false);
    expect(ctx.workspace.toast).toHaveBeenCalledWith(NO_SAVE_GAME_TEXT);
    expect(ctx.panels.run).not.toHaveBeenCalled();
  });

  it("a picker closed without a file runs nothing", async () => {
    expect(await loadSave(ctx, () => Promise.resolve(undefined))).toBe(false);
    expect(ctx.panels.run).not.toHaveBeenCalled();
    expect(ctx.workspace.toast).not.toHaveBeenCalled();
  });

  it("a file that is not JSON, or not an object, is refused before the game sees it", async () => {
    expect(await loadSave(ctx, picking("{ player", "broken.json"))).toBe(false);
    expect(ctx.workspace.toast).toHaveBeenCalledWith("Load save failed · broken.json is not JSON.");
    expect(await loadSave(ctx, picking("[1, 2]", "list.json"))).toBe(false);
    expect(ctx.workspace.toast).toHaveBeenCalledWith(
      "Load save failed · list.json is not a save: expected { player, session, rng }."
    );
    expect(ctx.panels.run).not.toHaveBeenCalled();
  });

  it("a save the game refuses is toasted with the game's reason and logged", async () => {
    ctx.panels.answers.set("game.saveImport", {
      code: errorCode.commandFailed,
      message: "[game] game.saveImport needs { player, session, rng } of game.saveExport."
    });
    expect(await loadSave(ctx, picking('{"player":{}}'))).toBe(false);
    expect(ctx.workspace.toast).toHaveBeenCalledWith(
      expect.stringContaining("game.saveImport needs { player, session, rng }")
    );
    expect(ctx.log.warn).toHaveBeenCalledWith(
      "gameView: save import failed",
      expect.objectContaining({ code: errorCode.commandFailed })
    );
  });
});

describe("pickFile", () => {
  it("answers the chosen file, and nothing when the picker is cancelled", async () => {
    const file = new File(["{}"], "a.json");
    const created: HTMLInputElement[] = [];
    const doc = {
      createElement: (tag: string) => {
        const input = document.createElement(tag) as HTMLInputElement;
        input.click = () => {};
        created.push(input);
        return input;
      }
    } as unknown as Document;

    const chosen = pickFile(doc);
    const [first] = created;
    Object.defineProperty(first, "files", { value: [file] });
    first?.dispatchEvent(new Event("change"));
    expect(await chosen).toBe(file);
    expect(first?.accept).toBe(".json,application/json");

    const cancelled = pickFile(doc);
    created[1]?.dispatchEvent(new Event("cancel"));
    expect(await cancelled).toBeUndefined();
  });
});

describe("the palette item", () => {
  it("is dimmed with the reason while the game has no game.saveImport", () => {
    const item = paletteItems(ctx).find(entry => entry.id === "game:load-save");
    expect(typeof item?.disabled === "function" ? item.disabled() : item?.disabled).toBe(false);
    ctx.link.manifestValue = manifestOf();
    expect(typeof item?.disabled === "function" ? item.disabled() : item?.disabled).toBe(
      NO_SAVE_IMPORT_TEXT
    );
  });

  it("runs loadSave when chosen", () => {
    ctx.link.manifestValue = manifestOf();
    paletteItems(ctx)
      .find(entry => entry.id === "game:load-save")
      ?.run();
    expect(ctx.workspace.toast).toHaveBeenCalledWith(NO_SAVE_GAME_TEXT);
  });
});
