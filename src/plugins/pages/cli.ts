/**
 * @file pages plugin — the moku-editor bin program: parse arguments, import the game HTML at run
 * time, start the server core, serve hub.serve(...) as the game server (`serve.ts`) with Bun HMR
 * on (off with `--no-hmr`), attach it to pages with its restart (the Hot reload switch, D-32),
 * write the discovery file `.moku/editor.json` (removed on stop and exit), print the URLs through
 * the branded console (MC1). A root whose `bunfig.toml` has `[serve.static]` is served from a
 * re-spawned bin with that cwd (`reexec.ts`). Without a game HTML file, a moku-game folder gets
 * its page from the engine (`engine-page.ts`, B5) and is served from a bin re-run under the page's
 * bunfig; this bin, the parent, runs the engine's keys watch until that child exits (D-55), and
 * the page sources watch that writes the page again when a `.dev.ts` or a scenario appears or
 * goes (`dev-watch.ts`, F307 b).
 * `--packed` serves `dist/assets` and watches no keys, and refuses a game with no pack.
 * `mcp` runs the stdio MCP bridge (`mcp/`, stdout for protocol frames only); `mcp-config`
 * prints the Claude Code setup; `e2e` runs a Playwright config once per project and spec file,
 * each on its own PORT (`e2e.ts`, D-52, D-53). `perf` measures phones (`perf/`): device mode with
 * the terminal as the pairing prompt, the tools page on the device port, live lines per phone log;
 * `perf mark`, `perf summary` and `perf compare` reach a running perf or read finished logs. The
 * token is never printed.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path/posix";
import { pathToFileURL } from "node:url";
import type { BrandConsole } from "@moku-labs/common/cli";
import { createBrandConsole } from "@moku-labs/common/cli";
import type { KeysWatcher } from "@moku-labs/game/cli";
import { createApp } from "../../server";
import { parseBinArgs } from "./args";
import { type FolderWatch, watchFolder, watchPageSources } from "./dev-watch";
import { withDevice } from "./device";
import { discoveryOf, publishDiscovery } from "./discovery";
import type { E2eDeps } from "./e2e";
import { processE2eDeps, runE2e } from "./e2e";
import type { EnginePageDeps, EnginePageOptions, GameCli } from "./engine-page";
import {
  gameFolderProblem,
  importGameCli,
  messageOf,
  packedAssets,
  packProblem,
  prepareEnginePage,
  watchEngineKeys
} from "./engine-page";
import { runBridge } from "./mcp/bridge";
import { mcpConfigLines } from "./mcp-config";
import { processPerfDeps } from "./perf/deps";
import { perfMark } from "./perf/mark";
import { perfCompare, perfSummary } from "./perf/report";
import { runPerf } from "./perf/run";
import type { PerfDeps } from "./perf/types";
import { processReexec, reexecBin, reexecEngine, stopWithParent } from "./reexec";
import type { GameServer } from "./serve";
import { createGameServer } from "./serve";
import { createStaticFetch } from "./static";
import type { BinArgs, McpConfigArgs, ReexecDeps, RunArgs, ServeArgs, Started } from "./types";

export type { Started } from "./types";

/**
 * The usage lines of `--help` and of an argument error.
 */
const USAGE = [
  "Usage: moku-editor [--root DIR] [--preload FILE]… [--serve-plugin FILE]… [--packed] [--device SERIAL]",
  "       moku-editor <game-html> [--port 3000] [--root .] [--no-hmr] [--packed] [--device SERIAL] [--help]",
  "       moku-editor mcp [<game-html>] [--port N] [--root DIR] [--no-hmr] [--packed] [--device SERIAL]",
  "       moku-editor mcp-config [<game-html>] [--port N]",
  "       moku-editor e2e -c <playwright config> [playwright args…]",
  "       moku-editor perf [--device SERIAL] [--lan] [--port 47600] [--out DIR] [--every 10] [--no-ui]",
  '       moku-editor perf mark "<label>" | perf summary <log.jsonl> | perf compare <a.jsonl> <b.jsonl>',
  "  without an HTML file, a moku-game folder (index.ts + config.ts) gets its page from the engine",
  "  mcp         stdio MCP server for Claude Code: uses the running editor, or starts it",
  "  mcp-config  print the .mcp.json snippet and the claude mcp add line",
  "  e2e         one Playwright run per project and spec file, each on its own PORT",
  "  perf        the --device phone over adb reverse (--lan: by pairing code): JSONL logs, heat, live lines, tools page on the port",
  "  --port, -p  port on 127.0.0.1 (0 = a random free port)",
  "  --root, -r  project root the editor reads and writes (default .)",
  "  --no-hmr    serve the game without hot reload (default: hot reload on)",
  "  --packed    serve dist/assets, no keys watch: new art shows after moku-game pack",
  "  --device    the one phone reached by wire (adb devices serial; default ANDROID_SERIAL): no flag, no phone"
];

/**
 * A module loaded from the game HTML file (a Bun HTML import: its default export is the bundle).
 */
export type PageModule = { readonly default?: unknown };

/**
 * What the bin talks to: the console, the HTML import, the process exit, the re-spawn of the real
 * process, the import of the engine's cli and the Playwright runs of `e2e`.
 *
 * @example
 * ```ts
 * // A unit test: a recording console, a stub HTML import, no real process.
 * const lines: string[] = [];
 * const deps: CliDeps = {
 *   ui: createBrandConsole({ write: line => lines.push(line), writeError: line => lines.push(line), color: false }),
 *   importPage: () => Promise.resolve({ default: { index: "web/index.html" } }),
 *   exit: () => undefined
 * };
 * await startBin(["--help"], deps); // { code: 0 }, lines hold the usage
 * ```
 */
export type CliDeps = {
  /** The branded console every line goes to (MC1). */
  readonly ui: BrandConsole;
  /** Imports the game HTML file from its file: URL, as a Bun HTML bundle. */
  readonly importPage: (url: string) => Promise<PageModule>;
  /** Exits the process, after a stop on SIGINT or SIGTERM. */
  readonly exit: (code: number) => void;
  /** The re-spawn of the real process; without it the bin serves itself and refuses the engine page. */
  readonly reexec?: ReexecDeps;
  /**
   * Imports `@moku-labs/game/cli` (`preparePage` and `watchKeys`) from a game root; default
   * `importGameCli`; tests pass a stub.
   */
  readonly importCli?: EnginePageDeps["importCli"];
  /**
   * The recursive folder watch that sees a new `.dev.ts` or scenario while the engine page runs
   * (F307 b); default `watchFolder` of `node:fs`; tests pass a fake.
   */
  readonly watchFolder?: FolderWatch;
  /** The `bun x` runs of `e2e`; default `processE2eDeps()`; tests pass a stub. */
  readonly e2e?: E2eDeps;
  /** What `perf` and its subcommands talk to; default `processPerfDeps()`; tests pass a stub. */
  readonly perf?: PerfDeps;
  /**
   * The environment `ANDROID_SERIAL` is read from (the phone by wire when `--device` is not
   * given); default none, so a test never picks up the shell's phone.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
};

/**
 * The editor server app of the bin.
 */
type EditorApp = ReturnType<typeof createApp>;

/**
 * True for the error Bun.serve throws when the port is taken.
 *
 * @param error - The thrown value.
 * @returns Whether the port is in use.
 * @example
 * ```ts
 * isPortInUse(Object.assign(new Error("listen failed"), { code: "EADDRINUSE" })); // true
 * ```
 */
function isPortInUse(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  return code === "EADDRINUSE" || /in use/i.test(error.message);
}

/**
 * Prints the usage lines.
 *
 * @param ui - The branded console.
 */
function printUsage(ui: BrandConsole): void {
  for (const line of USAGE) ui.info(line);
}

/**
 * The info log events the bin prints: the server log shows that the project index is on.
 */
const PRINTED_INFO = new Set(["files:project-on"]);

/**
 * Routes the warn and error log entries of the app, and the info entries in `PRINTED_INFO`, to
 * the branded console from now on (the default console sink is removed).
 *
 * @param app - The editor app.
 * @param ui - The branded console.
 */
function forwardLog(app: EditorApp, ui: BrandConsole): void {
  const sink = {
    /**
     * Writes one entry as a brand line.
     *
     * @param entry - The log entry.
     * @param entry.level - Its level.
     * @param entry.event - Its event name.
     * @param entry.data - Its payload.
     */
    write(entry: { level: string; event: string; data?: unknown }): void {
      const line =
        entry.data === undefined ? entry.event : `${entry.event} ${JSON.stringify(entry.data)}`;
      const isPrintedInfo = entry.level === "info" && PRINTED_INFO.has(entry.event);
      if (entry.level === "error") ui.error(line);
      else if (entry.level === "warn") ui.warn(line);
      else if (isPrintedInfo) ui.info(line);
    }
  };
  app.log.clearSinks();
  app.log.addSink(sink);
}

/**
 * Creates and starts the editor app for a project root.
 *
 * @param rootPath - The absolute project root.
 * @param ui - The branded console.
 * @param device - The phone the collector may reverse (E13), or undefined for none.
 * @returns The started app, or undefined after printing the error.
 */
async function startEditor(
  rootPath: string,
  ui: BrandConsole,
  device: string | undefined
): Promise<EditorApp | undefined> {
  try {
    const collector = device === undefined ? {} : { collector: { device } };
    const editor = createApp({
      pluginConfigs: { files: { root: rootPath }, pages: { gameUrl: "/" }, ...collector }
    });
    forwardLog(editor, ui);
    await editor.start();
    return editor;
  } catch (error) {
    ui.error(messageOf(error));
    return undefined;
  }
}

/**
 * Imports the game HTML file as a Bun HTML bundle.
 *
 * @param htmlPath - The absolute HTML path.
 * @param deps - The bin deps.
 * @returns The bundle, or undefined after printing the error.
 */
async function importGame(htmlPath: string, deps: CliDeps): Promise<object | undefined> {
  if (!existsSync(htmlPath)) {
    deps.ui.error(`[moku-editor] the game HTML file ${htmlPath} does not exist`);
    return undefined;
  }
  try {
    const page = await deps.importPage(pathToFileURL(htmlPath).href);
    if (typeof page.default === "object" && page.default !== null) return page.default;
    deps.ui.error(`[moku-editor] ${htmlPath} did not load as an HTML bundle`);
  } catch (error) {
    deps.ui.error(`[moku-editor] ${htmlPath} did not load: ${messageOf(error)}`);
  }
  return undefined;
}

/**
 * Prints the lockup and the URLs. The token is never printed.
 *
 * @param ui - The branded console.
 * @param port - The real port.
 * @param path - hub.path().
 * @param rootPath - The project root.
 * @param packed - Whether the pack is served.
 */
function printServing(
  ui: BrandConsole,
  port: number,
  path: string,
  rootPath: string,
  packed: boolean
): void {
  ui.lockup({ wordmark: "moku editor", label: "serve" });
  ui.box([
    `Game   http://127.0.0.1:${port}/`,
    `Tools  http://127.0.0.1:${port}${path}/`,
    `Root   ${rootPath}`
  ]);
  if (packed) ui.info("packed build: new art shows after moku-game pack");
  ui.info("Ctrl+C to stop");
}

/**
 * The release function when no discovery file was written.
 */
function keepNothing(): void {
  // Nothing was written, so nothing is removed.
}

/**
 * Writes `.moku/editor.json` for the MCP bridge. A failed write is a warning (without the token):
 * the bin keeps serving.
 *
 * @param editor - The started editor.
 * @param port - The real port.
 * @param paths - The absolute root and game HTML paths.
 * @param paths.rootPath - The project root.
 * @param paths.htmlPath - The game HTML file.
 * @param ui - The branded console.
 * @returns The release function (removes the file), a no-op when nothing was written.
 */
function writeDiscoveryFile(
  editor: EditorApp,
  port: number,
  paths: { readonly rootPath: string; readonly htmlPath: string },
  ui: BrandConsole
): () => void {
  const discovery = discoveryOf({
    pid: process.pid,
    port,
    path: editor.hub.path(),
    token: editor.hub.token(),
    root: paths.rootPath,
    html: paths.htmlPath,
    startedAt: Date.now()
  });
  try {
    return publishDiscovery(paths.rootPath, discovery);
  } catch (error) {
    ui.warn(`[moku-editor] could not write .moku/editor.json: ${messageOf(error)}`);
    return keepNothing;
  }
}

/**
 * The stop function of a serving bin: the discovery file goes first, then the editor (it closes
 * its sockets), then the current game server, bounded (Bun's stop does not resolve while a close
 * is in flight).
 *
 * @param editor - The started editor.
 * @param game - The game server (the current one after any Hot reload restart).
 * @param release - Removes the discovery file.
 * @returns The stop function.
 */
function stopper(editor: EditorApp, game: GameServer, release: () => void): () => Promise<void> {
  return async function stop(): Promise<void> {
    release();
    await editor.stop();
    await game.stop();
  };
}

/**
 * Prints the `.mcp.json` snippet and the `claude mcp add` line verbatim, for copying.
 *
 * @param ui - The branded console.
 * @param args - The `mcp-config` arguments.
 */
function printMcpConfig(ui: BrandConsole, args: McpConfigArgs): void {
  for (const line of mcpConfigLines(args)) ui.line(line);
}

/**
 * Imports the game, starts the editor, serves and writes the discovery file; resolves while the
 * server runs.
 *
 * @param args - The `run` arguments with the game HTML file.
 * @param deps - The bin deps.
 * @returns 0 with the stop function while serving, or 1 on a runtime error.
 */
async function serveGame(args: ServeArgs, deps: CliDeps): Promise<Started> {
  const { ui } = deps;
  const htmlPath = resolve(args.html);
  const rootPath = resolve(args.root);
  const packed = args.packed === true;

  // A packed run serves the pack, so it needs one.
  const noPack = packed ? packProblem(rootPath) : undefined;
  if (noPack !== undefined) {
    ui.error(noPack);
    return { code: 1 };
  }

  const bundle = await importGame(htmlPath, deps);
  if (bundle === undefined) return { code: 1 };

  const editor = await startEditor(rootPath, ui, args.device);
  if (editor === undefined) return { code: 1 };

  let game: GameServer;
  let options: ReturnType<typeof editor.hub.serve>;
  try {
    options = editor.hub.serve({
      port: args.port,
      // Bun HMR reloads the game page on a save (D-23), unless `--no-hmr`; `console: true`
      // forwards the browser console.
      development: { hmr: args.hmr, console: true },
      routes: { "/": bundle },
      fetch: createStaticFetch(packed ? packedAssets(rootPath) : rootPath, editor.hub.guard)
    });
    // A wait for Bun's bundler that was cut or failed is one warning; the restart goes on (D-57).
    game = createGameServer(options, (code, reason) => editor.hub.closeAll(code, reason), {
      warn: message => ui.warn(message)
    });
  } catch (error) {
    const portTaken = `[moku-editor] port ${args.port} is in use · try --port ${args.port + 1}`;
    const message = isPortInUse(error) ? portTaken : `[moku-editor] ${messageOf(error)}`;
    ui.error(message);
    await editor.stop();
    return { code: 1 };
  }

  // The Hot reload switch restarts the game server on the same port (D-32): the hub closes every
  // socket with 1012 first (U11) and keeps its token.
  editor.pages.attachServer(options, next => game.restart(next));
  const port = game.current().port ?? args.port;
  const release = writeDiscoveryFile(editor, port, { rootPath, htmlPath }, ui);
  printServing(ui, port, editor.hub.path(), rootPath, packed);
  return { code: 0, stop: stopper(editor, game, release) };
}

/**
 * Serves the game HTML file: from a re-spawned bin when `deps.reexec` asks for one (then the
 * child's exit code), here otherwise.
 *
 * @param args - The `run` arguments with the game HTML file.
 * @param deps - The bin deps.
 * @returns The child's code, or what serving here started.
 */
async function serveOrReexec(args: ServeArgs, deps: CliDeps): Promise<Started> {
  const reexecCode = deps.reexec === undefined ? undefined : await reexecBin(args, deps.reexec);
  return reexecCode === undefined ? serveGame(args, deps) : { code: reexecCode };
}

/**
 * Stops the engine's keys watch. A throw of `close()` is one warning: the child's exit code is
 * still answered.
 *
 * @param keys - The running watch.
 * @param ui - The branded console.
 */
function closeKeys(keys: KeysWatcher, ui: BrandConsole): void {
  try {
    keys.close();
  } catch (error) {
    ui.warn(messageOf(error));
  }
}

/**
 * Writes the engine page again with the options and the cli of the first write: what the page
 * sources watch calls when a `.dev.ts` or a scenario appears or goes (F307 b).
 *
 * @param rootPath - The absolute game root.
 * @param options - The options of the first write.
 * @param cli - The engine's cli that wrote the page.
 * @returns The rewrite; it rejects with the error line when the engine refuses the page.
 */
function pageRewriter(
  rootPath: string,
  options: EnginePageOptions,
  cli: GameCli
): () => Promise<void> {
  return async () => {
    const again = await prepareEnginePage(rootPath, options, {
      importCli: () => Promise.resolve(cli)
    });
    if (typeof again === "string") throw new Error(again);
  };
}

/**
 * Serves the engine page of a moku-game folder (B5): the engine writes the page with the editor's
 * agent (`engine-page.ts`), this bin starts the engine's keys watch (D-54, D-55), then re-runs
 * itself under the page's bunfig and serves its HTML (D-51). The watch runs here, in the parent,
 * until the child exits. Only the real process re-runs, so unit seams without `deps.reexec` are
 * refused. This bin catches no signal before the spawn (`main`): a SIGINT or SIGTERM while the page
 * is written or the first scan runs ends the process, so no child is spawned and the watch, which
 * lives in this process, ends with it. `--packed` starts no watch, and a game with no pack is
 * refused before the page is written.
 *
 * @param args - The `run` arguments without a game HTML file.
 * @param deps - The bin deps.
 * @returns The child's exit code; 2 when the root is not a moku-game folder; 1 when the page
 * cannot be written, the keys watch cannot start, `--packed` finds no pack, or there is no real
 * process.
 */
async function runEngine(args: RunArgs, deps: CliDeps): Promise<Started> {
  const { ui, reexec } = deps;

  // Only the real process can re-run itself: a seam without reexec is refused.
  if (reexec === undefined) {
    ui.error("[moku-editor] the engine page needs the real process: pass the game HTML file");
    return { code: 1 };
  }

  // The root must be a moku-game folder: index.ts and config.ts.
  const cwd = reexec.cwd();
  const rootPath = resolve(cwd, args.root);
  const problem = gameFolderProblem(rootPath);
  if (problem !== undefined) {
    ui.error(problem);
    return { code: 2 };
  }

  // A packed run serves the pack, so it needs one.
  const noPack = args.packed === true ? packProblem(rootPath) : undefined;
  if (noPack !== undefined) {
    ui.error(noPack);
    return { code: 1 };
  }

  // The engine writes the page with the editor's agent; its error line is printed as is.
  const options = { preload: args.preload, servePlugins: args.servePlugins, cwd, main: Bun.main };
  const prepared = await prepareEnginePage(rootPath, options, {
    importCli: deps.importCli ?? importGameCli
  });
  if (typeof prepared === "string") {
    ui.error(prepared);
    return { code: 1 };
  }

  // The engine's keys watch resolves after its first scan: generated/ is fresh before the child
  // serves. A failed scan is one warning and the bin goes on; a refused game is the error line.
  // A packed run watches no keys: it serves the pack.
  const keys =
    args.packed === true
      ? undefined
      : await watchEngineKeys(rootPath, prepared.cli, message => ui.warn(message));
  if (typeof keys === "string") {
    ui.error(keys);
    return { code: 1 };
  }

  // A .dev.ts module or a scenario that appears or goes while the game runs writes the page again
  // with the same options (F307 b): main.ts imports them by name, and Bun reloads the page.
  const rewrite = pageRewriter(rootPath, options, prepared.cli);
  const sources = watchPageSources(rootPath, rewrite, {
    watch: deps.watchFolder ?? watchFolder,
    onError: message => ui.warn(message)
  });

  // Re-run the bin under the page's bunfig and answer the child's code. The watches stop with the
  // child, however it ends: its exit, a forwarded signal, or a throw of the spawn.
  try {
    return { code: await reexecEngine(prepared.page, args, reexec) };
  } finally {
    sources.close();
    if (keys !== undefined) closeKeys(keys, ui);
  }
}

/**
 * Runs one of the four perf commands with the perf deps.
 *
 * @param args - The perf arguments.
 * @param deps - The bin deps (`deps.perf`, else the real process).
 * @returns `perf`: 0 with the stop function, or 1; the others: their exit code.
 */
async function startPerf(
  args: Extract<BinArgs, { kind: "perf" | "perf-mark" | "perf-summary" | "perf-compare" }>,
  deps: CliDeps
): Promise<Started> {
  const perf = deps.perf ?? processPerfDeps();
  if (args.kind === "perf") return runPerf(args, perf, deps.ui);
  if (args.kind === "perf-mark") return { code: await perfMark(args, perf, deps.ui) };
  if (args.kind === "perf-summary") return { code: await perfSummary(args, perf, deps.ui) };
  return { code: await perfCompare(args, perf, deps.ui) };
}

/**
 * Parses and dispatches: help, an argument error, `mcp-config`, `mcp`, `e2e`, the four `perf`
 * commands, the engine page when no game HTML file is given, or serving the game HTML file (from
 * a re-spawned bin when `deps.reexec` asks for one: then the child's exit code).
 *
 * @param argv - Arguments after the script name.
 * @param deps - The bin deps.
 * @returns The exit code (0 help, mcp-config, the mcp bridge after stdin ended, or serving; 1
 * runtime error; 2 bad arguments or a root that is not a moku-game folder; for `e2e` the code of
 * its Playwright runs; for `perf mark|summary|compare` theirs) and, while serving or measuring,
 * the stop function.
 */
export async function startBin(argv: readonly string[], deps: CliDeps): Promise<Started> {
  const { ui } = deps;
  const args = withDevice(parseBinArgs(argv), deps.env ?? {});

  // Help and argument errors print the usage.
  if (args.kind === "help") {
    printUsage(ui);
    return { code: 0 };
  }
  if (args.kind === "error") {
    ui.error(args.message);
    printUsage(ui);
    return { code: 2 };
  }

  // The two MCP subcommands.
  if (args.kind === "mcp-config") {
    printMcpConfig(ui, args);
    return { code: 0 };
  }
  if (args.kind === "mcp") return { code: await runBridge(args) };
  if (args.kind === "e2e") return { code: await runE2e(args, deps.e2e ?? processE2eDeps(), ui) };
  if (args.kind === "run") return startServing(args, deps);
  return startPerf(args, deps);
}

/**
 * Serves: the engine page when no game HTML file is given, else the game HTML file.
 *
 * @param args - The `run` arguments.
 * @param deps - The bin deps.
 * @returns What serving started.
 */
function startServing(args: RunArgs, deps: CliDeps): Promise<Started> {
  // Without a game HTML file the engine writes the page; with one the bin serves it.
  if (args.html === undefined) return runEngine(args, deps);
  return serveOrReexec({ ...args, html: args.html }, deps);
}

/**
 * A handler that stops the bin once, prints "stopped" and exits 0.
 *
 * @param stop - The stop function of the running bin.
 * @param deps - The bin deps.
 * @returns The signal handler.
 */
export function stopOnce(stop: () => Promise<void>, deps: CliDeps): () => Promise<void> {
  let stopping = false;

  return async function onSignal(): Promise<void> {
    if (stopping) return;
    stopping = true;
    try {
      await stop();
    } catch (error) {
      deps.ui.error(messageOf(error));
    }
    deps.ui.info("stopped");
    deps.exit(0);
  };
}

/**
 * The Bun HTML import of the game page (run time, so Bun bundles it on demand).
 *
 * @param url - file: URL of the HTML file.
 * @returns The module.
 * @example
 * ```ts
 * const page = await importPage(pathToFileURL("web/index.html").href);
 * ```
 */
function importPage(url: string): Promise<PageModule> {
  return import(url);
}

/**
 * Exits this process.
 *
 * @param code - Exit code.
 */
function exit(code: number): void {
  // eslint-disable-next-line unicorn/no-process-exit -- the bin's own exit after SIGINT/SIGTERM
  process.exit(code);
}

/**
 * The deps of the real process.
 *
 * @returns Console, HTML import, exit and re-spawn of this process.
 * @example
 * ```ts
 * await main(Bun.argv.slice(2), processDeps());
 * ```
 */
function processDeps(): CliDeps {
  return {
    ui: createBrandConsole(),
    importPage,
    exit,
    reexec: processReexec(),
    env: process.env // @env-allow — ANDROID_SERIAL, the phone by wire without --device
  };
}

/**
 * Stops a serving bin once on SIGINT or SIGTERM; a re-spawned bin also once its parent is gone.
 *
 * @param stop - The stop function of the running bin.
 * @param deps - The bin deps.
 * @param parent - The parent pid read at process start (`main`); undefined without `deps.reexec`.
 * @returns The handler, so a signal caught during the start can run it.
 */
function stopOnSignals(
  stop: () => Promise<void>,
  deps: CliDeps,
  parent: number | undefined
): () => Promise<void> {
  const onSignal = stopOnce(stop, deps);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  // A re-spawned bin also stops once its parent is gone (A4).
  if (deps.reexec !== undefined) {
    const onOrphan = (): void => {
      void onSignal();
    };
    stopWithParent(deps.reexec, onOrphan, parent);
  }
  return onSignal;
}

/** A SIGINT or SIGTERM caught while the bin starts. */
type EarlySignals = {
  /** Whether a signal came before the bin served. */
  readonly caught: () => boolean;
  /** Removes the early handlers. */
  readonly release: () => void;
};

/**
 * Catches SIGINT and SIGTERM from the start of a bin that serves a game HTML file, so a signal
 * that lands while it starts is remembered instead of killing the process with the default action
 * (exit 143).
 *
 * @returns Whether a signal came, and the removal of the handlers.
 * @example
 * ```ts
 * const early = catchSignalsEarly();
 * // … the bin starts …
 * early.release();
 * early.caught(); // true when Ctrl+C came during the start
 * ```
 */
function catchSignalsEarly(): EarlySignals {
  let caught = false;
  const onSignal = (): void => {
    caught = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    caught: () => caught,
    release: () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  };
}

/**
 * Runs the bin; resolves with the exit code (0 help or serving, 1 runtime error, 2 bad arguments;
 * `e2e`: a failed Chromium install's code, 1 when the tests cannot be listed, else the first
 * failing code of its Playwright runs, or 0). A serving bin stops once on SIGINT or SIGTERM; a
 * re-spawned one also when its parent is gone (A4: a parent killed by SIGKILL forwards no signal).
 * The parent pid is read first thing, before the start: the bin prints its ready lines and writes
 * the discovery file while it starts, so a parent can die before the watch begins; read after the
 * start, the pid would be the adopter's and the bin would serve on alone.
 * `e2e` keeps the default signal action: a Ctrl+C reaches its Playwright child through the
 * terminal's process group. The engine form (no game HTML file) keeps it too, until its child is
 * spawned: that bin never serves, so a signal before the spawn ends it (130 for SIGINT, 143 for
 * SIGTERM) and no child is spawned; from the spawn on the signals are forwarded (`reexec.ts`).
 *
 * @param argv - Arguments after the script name.
 * @param deps - The bin deps (default: this process).
 * @returns The exit code.
 * @example
 * ```ts
 * process.exitCode = await main(Bun.argv.slice(2));
 * ```
 */
export async function main(
  argv: readonly string[],
  deps: CliDeps = processDeps()
): Promise<number> {
  // The parent pid at process start: a parent that dies while the bin starts is still seen (A4).
  const parent = deps.reexec?.ppid();

  // A bin given a game HTML file, and a perf run, own their signals from the start (a Ctrl+C
  // during the start must not leave .moku/perf.json behind). Other commands keep the default
  // action, the engine form too: it never serves here, so a caught signal would be lost.
  const parsed = parseBinArgs(argv);
  const servesHtml = parsed.kind === "run" && parsed.html !== undefined;
  const ownsSignals = servesHtml || parsed.kind === "perf";
  const early = ownsSignals ? catchSignalsEarly() : undefined;
  const { code, stop } = await startBin(argv, deps).catch((error: unknown) => {
    early?.release();
    throw error;
  });

  // The real handlers go on before the early ones come off: no gap for a signal.
  const onSignal = stop === undefined ? undefined : stopOnSignals(stop, deps, parent);
  early?.release();
  if (onSignal !== undefined && early?.caught() === true) await onSignal();
  return code;
}
