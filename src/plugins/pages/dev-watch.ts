/**
 * @file pages plugin — the watch of the engine page's sources (F307 b). The engine writes
 * `.moku/main.ts` with one import per `.dev.ts` module and per scenario of `tests/scenarios/`, but
 * the bin calls `preparePage` once: a module or a scenario that appears later never reaches the
 * page. This watch runs in the parent bin next to the keys watch and calls `preparePage` again when
 * such a file appears or goes; the engine writes only what changed, and Bun reloads the page.
 */
import { watch as fsWatch } from "node:fs";

/**
 * The folders under the game whose files never reach the page: the installs and the dot folders
 * (`.moku/` itself, `.git/`).
 */
const SKIPPED = /(?:^|\/)(?:node_modules|\.[^/]+)\//u;

/**
 * Time to wait after the last event before the page is written again: a save or a `git checkout`
 * fires a burst of events.
 */
const SETTLE_MS = 100;

/**
 * A recursive watch of a folder: calls `onChange` with the path of a changed file relative to the
 * folder (undefined when the platform does not name it).
 *
 * @example
 * ```ts
 * const watch: FolderWatch = (folder, onChange) => fs.watch(folder, { recursive: true }, (_e, f) => onChange(f ?? undefined));
 * ```
 */
export type FolderWatch = (
  folder: string,
  onChange: (file: string | undefined) => void
) => { close(): void };

/**
 * The running watch.
 *
 * @example
 * ```ts
 * const watcher: PageSourcesWatcher = watchPageSources(root, rewrite, deps);
 * watcher.close();
 * ```
 */
export type PageSourcesWatcher = { close(): void };

/**
 * The watch and where a failed rewrite goes.
 *
 * @example
 * ```ts
 * const deps: PageSourcesDeps = { watch: watchFolder, onError: message => ui.warn(message) };
 * ```
 */
export type PageSourcesDeps = {
  /** The recursive folder watch. */
  readonly watch: FolderWatch;
  /** Called with the message of a failed rewrite; the watch goes on. */
  readonly onError: (message: string) => void;
};

/**
 * The recursive watch of `node:fs`.
 *
 * @param folder - The folder.
 * @param onChange - Called with the changed file, relative to the folder.
 * @returns The watcher.
 * @example
 * ```ts
 * const watcher = watchFolder("/games/timber", file => seen.push(file));
 * watcher.close();
 * ```
 */
export const watchFolder: FolderWatch = (folder, onChange) =>
  fsWatch(folder, { recursive: true }, (_event, file) => {
    onChange(file ?? undefined);
  });

/**
 * Whether a changed file is one `main.ts` imports by name: a `.dev.ts` module or a scenario of
 * `tests/scenarios/`, outside `node_modules` and the dot folders.
 *
 * @param file - The path relative to the game folder, `/` or `\` separated.
 * @returns True for a page source.
 * @example
 * ```ts
 * isPageSource("features/pass/pass.dev.ts"); // true
 * isPageSource("tests/scenarios/full.ts"); // true
 * isPageSource("features/pass/pass.ts"); // false
 * ```
 */
export function isPageSource(file: string): boolean {
  const path = file.replaceAll("\\", "/");
  if (SKIPPED.test(path)) return false;
  return path.endsWith(".dev.ts") || path.startsWith("tests/scenarios/");
}

/**
 * Watches the game folder for page sources that appear or go, and calls `rewrite` once the events
 * settle. A failed rewrite is one `onError` and the watch goes on; `close` stops the watch and a
 * rewrite still waiting.
 *
 * @param root - The game folder.
 * @param rewrite - Writes the page again (`preparePage` with the bin's options).
 * @param deps - The folder watch and the error line.
 * @returns The running watch.
 * @example
 * ```ts
 * const watcher = watchPageSources(root, rewritePage, { watch: watchFolder, onError: message => ui.warn(message) });
 * watcher.close();
 * ```
 */
export function watchPageSources(
  root: string,
  rewrite: () => Promise<void>,
  deps: PageSourcesDeps
): PageSourcesWatcher {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = (): void => {
    timer = undefined;
    rewrite().catch((error: unknown) => {
      deps.onError(error instanceof Error ? error.message : String(error));
    });
  };

  const watcher = deps.watch(root, file => {
    if (file === undefined || !isPageSource(file)) return;
    clearTimeout(timer);
    timer = setTimeout(run, SETTLE_MS);
  });

  return {
    close: () => {
      clearTimeout(timer);
      watcher.close();
    }
  };
}
