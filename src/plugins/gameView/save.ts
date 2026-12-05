/**
 * @file gameView plugin — «Load a save into the game…» (F285): the person picks a JSON file (what
 * `game.saveExport` gives), it goes to the linked game as `game.saveImport { save }` through
 * panels.run (R9), and a toast says how it went. The same tools page serves `moku-editor perf`, so
 * a phone linked there gets a chosen save without adb forward. Only a palette choice starts it.
 */
import { linkPlugin } from "../link";
import { panelsPlugin } from "../panels";
import type { Json } from "../registry/protocol";
import { workspacePlugin } from "../workspace";
import { isObject } from "./capture/shot";
import { gameReady } from "./commands";
import { reportFailure } from "./report";
import type { GameViewCtx } from "./types";

/** The engine's dev command that replaces the player, the session and the rng with a save. */
export const SAVE_IMPORT = "game.saveImport";

/** Toast when no game with `game.saveImport` is linked. */
export const NO_SAVE_GAME_TEXT = "No game to load a save into. Connect a dev or debug build first.";

/** Tooltip of the palette item when the game has no `game.saveImport`. */
export const NO_SAVE_IMPORT_TEXT = "The game has no game.saveImport (dev and debug builds only)";

/** The files the picker offers. */
const ACCEPT = ".json,application/json";

/**
 * Asks the person for one file through a hidden file input.
 *
 * @param doc - The tools page document.
 * @returns The chosen file, or undefined when the picker was closed without one.
 */
export function pickFile(doc: Document): Promise<File | undefined> {
  return new Promise(resolve => {
    const input = doc.createElement("input");
    /** Answers the chosen file: none after a cancel. */
    const settle = (): void => {
      resolve(input.files?.[0]);
    };
    input.type = "file";
    input.accept = ACCEPT;
    input.addEventListener("change", settle, { once: true });
    input.addEventListener("cancel", settle, { once: true });
    input.click();
  });
}

/**
 * Reads a save file: JSON whose top level is an object. The game checks the trees itself.
 *
 * @param text - The file text.
 * @param name - The file name, for the message.
 * @returns The save.
 * @throws {Error} When the text is not JSON or not an object.
 * @example
 * ```ts
 * parseSave('{"player":{},"session":{},"rng":{"seed":42,"streams":{}}}', "boost.json").rng; // { seed: 42, streams: {} }
 * ```
 */
export function parseSave(text: string, name: string): { [key: string]: Json } {
  let value: Json;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${name} is not JSON.`);
  }
  if (!isObject(value))
    throw new Error(`${name} is not a save: expected { player, session, rng }.`);
  return value;
}

/**
 * Loads a save the person picks into the linked game: without a game that has `game.saveImport`
 * it toasts why; a closed picker does nothing; a bad file or a refused import is toasted and
 * logged.
 *
 * @param ctx - Domain context of gameView.
 * @param pick - Asks for the file (the page's file picker by default).
 * @returns True when the game took the save.
 */
export async function loadSave(
  ctx: GameViewCtx,
  pick: () => Promise<File | undefined> = () => pickFile(document)
): Promise<boolean> {
  // Guard: a linked game that takes a save.
  const workspace = ctx.require(workspacePlugin);
  if (!gameReady(ctx.require(linkPlugin), SAVE_IMPORT)) {
    workspace.toast(NO_SAVE_GAME_TEXT);
    return false;
  }

  // Pick: a closed picker is no request.
  const file = await pick();
  if (file === undefined) return false;

  // Load: read and check the file, hand it to the game, say how it went.
  try {
    const save = parseSave(await file.text(), file.name);
    await ctx.require(panelsPlugin).run(SAVE_IMPORT, { save });
    workspace.toast(`✓ Save loaded · ${file.name}`);
    return true;
  } catch (error) {
    reportFailure(ctx, "Load save failed", "gameView: save import failed", error);
    return false;
  }
}
