/**
 * @file gameView plugin — the game's own commands in the palette (F307 a): one Commands item per
 * command of the game's `.dev` modules, following the manifest. The editor's commands
 * (`editor.*`) and the engine's doors (`game.*`) have their own controls and are left out. A
 * command with input asks for it as JSON first; every run goes through panels.run (R9).
 */
import { linkPlugin } from "../link";
import { panelsPlugin } from "../panels";
import type { CommandDescriptor, InputSchema, Json, Manifest } from "../registry/protocol";
import { workspacePlugin } from "../workspace";
import type { PaletteItem } from "../workspace/types";
import { reportFailure } from "./report";
import type { GameViewCtx } from "./types";

/** The id prefix of these palette items. */
const ITEM_PREFIX = "game:command:";

/** The command ids that are not the game's own: the editor's and the engine's doors. */
const NOT_OWN = /^(?:editor|game)\./u;

/** The first value of a required field in the prefilled input, by kind. */
const BLANKS: Readonly<Record<string, Json>> = {
  string: "",
  number: 0,
  boolean: false,
  json: null // eslint-disable-line unicorn/no-null -- JSON null is the blank of a json field
};

/** The toast of an input that is not a JSON object. */
const NOT_AN_OBJECT = "The input is not a JSON object.";

/**
 * Asks the person for text, as `window.prompt` does: the text, or null when cancelled.
 */
type Ask = (message: string, initial: string) => string | null;

/**
 * Whether a command is one of the game's own (a `.dev` module's), not the editor's or a door.
 *
 * @param command - A manifest command.
 * @returns True for the game's own.
 * @example
 * ```ts
 * isGameOwn({ id: "daily.nextDay", title: "Next day", input: {}, effect: "cheat" }); // true
 * ```
 */
function isGameOwn(command: CommandDescriptor): boolean {
  return !NOT_OWN.test(command.id);
}

/**
 * The fields of an input schema as the prompt names them: `amount: number, note?: string`.
 *
 * @param input - The schema.
 * @returns The text.
 * @example
 * ```ts
 * schemaLine({ amount: "number", note: "string?" }); // "amount: number, note?: string"
 * ```
 */
function schemaLine(input: InputSchema): string {
  return Object.entries(input)
    .map(([key, kind]) =>
      kind.endsWith("?") ? `${key}?: ${kind.slice(0, -1)}` : `${key}: ${kind}`
    )
    .join(", ");
}

/**
 * The prefilled input: each required field with a blank of its kind.
 *
 * @param input - The schema.
 * @returns The JSON text.
 * @example
 * ```ts
 * prefill({ amount: "number", note: "string?" }); // '{"amount":0}'
 * ```
 */
function prefill(input: InputSchema): string {
  const required = Object.entries(input).filter(([, kind]) => !kind.endsWith("?"));
  return JSON.stringify(
    Object.fromEntries(required.map(([key, kind]) => [key, BLANKS[kind] ?? ""]))
  );
}

/**
 * Whether a parsed value is a JSON object: not null, not an array, not a primitive.
 *
 * @param value - What `JSON.parse` gave.
 * @returns True for an object.
 * @example
 * ```ts
 * isJsonObject({ amount: 50 }); // true
 * isJsonObject([1]); // false
 * ```
 */
function isJsonObject(value: unknown): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The input of a run: `{}` for a command without fields, else what the person types as a JSON
 * object; undefined when they cancel.
 *
 * @param command - The command.
 * @param ask - The prompt.
 * @returns The input, or undefined.
 * @throws {Error} When the text is not a JSON object.
 */
function inputOf(command: CommandDescriptor, ask: Ask): Json | undefined {
  if (Object.keys(command.input).length === 0) return {};

  const text = ask(
    `${command.title} (${command.id}): ${schemaLine(command.input)}`,
    prefill(command.input)
  );
  if (text === null) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(NOT_AN_OBJECT);
  }
  if (!isJsonObject(value)) throw new Error(NOT_AN_OBJECT);
  return value;
}

/**
 * Runs one game command from the palette: asks for its input when it has fields, runs it through
 * panels.run and toasts how it went.
 *
 * @param ctx - Domain context of gameView.
 * @param command - The command.
 * @param ask - The prompt; `window.prompt` by default.
 * @returns Resolves when the run settled or was cancelled.
 */
async function runGameCommand(
  ctx: GameViewCtx,
  command: CommandDescriptor,
  ask: Ask = (message, initial) => globalThis.prompt(message, initial)
): Promise<void> {
  try {
    const input = inputOf(command, ask);
    if (input === undefined) return;
    await ctx.require(panelsPlugin).run(command.id, input);
    ctx.require(workspacePlugin).toast(`✓ ${command.title}`);
  } catch (error) {
    reportFailure(ctx, `${command.title} failed`, "gameView: game command failed", error);
  }
}

/**
 * The palette items of the game's own commands in a manifest. A command this build refuses is
 * dimmed with the reason.
 *
 * @param ctx - Domain context of gameView.
 * @param manifest - The game's manifest.
 * @returns One Commands item per game command, in manifest order.
 */
export function gameCommandItems(ctx: GameViewCtx, manifest: Manifest): readonly PaletteItem[] {
  return manifest.commands
    .filter(command => isGameOwn(command))
    .map(command => {
      const refused =
        command.allowed === false ? `This build refuses it: ${command.reason ?? "refused"}` : false;
      return {
        id: `${ITEM_PREFIX}${command.id}`,
        group: "Commands",
        label: command.title,
        hint: command.id,
        keywords: `game dev command ${command.id} ${command.effect}`,
        disabled: () => refused,
        run: () => {
          void runGameCommand(ctx, command);
        }
      };
    });
}

/**
 * Keeps the palette's game commands in step with the manifest: every manifest replaces them, and
 * a lost game takes them away.
 *
 * @param ctx - Domain context of gameView.
 * @returns Stops following and removes the items.
 */
export function watchGameCommands(ctx: GameViewCtx): () => void {
  const workspace = ctx.require(workspacePlugin);
  let remove: (() => void) | undefined;

  const stop = ctx.require(linkPlugin).onManifest(manifest => {
    remove?.();
    remove =
      manifest === undefined ? undefined : workspace.palette.add(gameCommandItems(ctx, manifest));
  });

  return () => {
    stop();
    remove?.();
    remove = undefined;
  };
}
