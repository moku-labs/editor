# pages

> Complex plugin (server core). It serves the tools page and its assets from the editor server. It also serves the `hello` route that the game page's bridge calls to learn the websocket URL and the token. The `moku-editor` bin lives here too, with its `mcp` and `mcp-config` subcommands, the `.moku/editor.json` discovery file and the `perf` CLI (`perf/`, see "The perf CLI").

`onInit` checks the config, finds the built page and registers five routes with `hub.addRoutes`. There is no `onStart` and no `onStop`. After `stop` the hub has no token, so the page, `hello` and a `hmr` POST answer 503.

## Configuration

Set through `pluginConfigs.pages`. Defaults are in `index.ts`.

| Option | Type | Default | Meaning and rule |
|---|---|---|---|
| `title` | `string` | `"moku editor"` | Tools page `<title>` and `ToolsBoot.title`. 1 to 120 characters. |
| `editorUrl` | `string` | `"vscode://file/{path}:{line}"` | "Open in editor" link template. `{path}` is the absolute file path, `{line}` the 1-based line. Must contain `{path}`. The scheme cannot be `javascript`, `data` or `vbscript`, in any case. |
| `pageDir` | `string \| undefined` | `undefined` | Folder with the built page (`index.html` and `assets/`). A set value wins, built or not. `undefined` tries `dist/tools` next to the bundled module, then the repo `dist/tools`. |
| `gameUrl` | `string` | `"/"` | Same-origin URL of the game page the tools page embeds. Starts with `/`, not with `//`, and has no `\`. |
| `toolsPage` | `boolean` | `true` | Serve the tools page and its assets. `false` (`moku-editor perf --no-ui`) answers 404 `tools page off (moku-editor perf --no-ui)` on `P`, `P/` and `P/assets/*` after the guard; `P/hello` and `P/hmr` are unchanged. |

A bad value makes `createApp` throw `[moku-editor] pages.<field> <problem>.` with a fix line below it. A `toolsPage` that is not a boolean throws a `TypeError`: `[moku-editor] pages.toolsPage is <value>.` and `  Give true or false; false is moku-editor perf --no-ui.`

## API

`app.pages` (`PagesApi`):

| Member | Signature | Notes |
|---|---|---|
| `routes` | `routes(): EditorRoutes` | A copy of the routes registered with the hub in `onInit`. |
| `attachServer` | `attachServer(options: BunServeOptions, restart?: RestartServer): void` | The bin calls it right after its first `Bun.serve`. The bin owns hot reload from then on; HMR is read from `options.development`; the state is published with `hub.publish("hotReload", …)`. `restart(options)` stops the bin's current server and serves `options` on the same port; with it `setHotReload` can switch (see Hot reload). |
| `hotReload` | `hotReload(): HotReload` | A fresh `{ hmr, owner }`. Owner `"server"` with `hmr: false` until `attachServer`. |
| `setHotReload` | `setHotReload(on: boolean): Promise<boolean>` | The bin with a restart switches: true at once, the server restarts after the answer. The same value answers true. Owner `"server"` always answers false. Publishes the state in every case. |
| `attachPerf` | `attachPerf(output: PerfOutput): void` | `runPerf` calls it once, after `hub.listenDevices`. From then on each `collector:session` prints the live lines of the perf command through `output` (the bin's brand console). Without it the hook prints nothing. |

```ts
Object.keys(editor.pages.routes()); // ["/__editor", "/__editor/", "/__editor/hello", "/__editor/hmr", "/__editor/assets/*"]
editor.pages.hotReload(); // { hmr: true, owner: "bin" } in the bin
await editor.pages.setHotReload(false); // true: the bin's server restarts without HMR
```

`AttachedServer` is `{ port?, stop(closeActiveConnections?) }`; Bun's Server is one. `serve.ts` uses it for the bin's game server. `RestartServer` is `(options: BunServeOptions) => Promise<void>`. Both are in `types.ts`.

### Hot reload (R6, D-23, D-32)

The bin serves the game with Bun HMR on: Bun reloads the game page after a source save. The
editor does not hold, delay or queue that reload; the bridge keeps the game state across it
(see bridge README, Checkpoint). `--no-hmr` starts the bin without it.

The Hot reload switch changes it while the bin runs. Bun cannot switch HMR on a running server
(spike below), so the bin restarts its server with HMR flipped, on the same port (D-32):

1. `POST P/hmr { hmr }` calls `setHotReload(on)`. The bin owns the server, gave its restart, and
   `on` differs from `hmr`.
2. The asked state is set and published (`hotReload` to every tools page) at once. The POST
   answers 200 with it.
3. On the next macrotask, after the answer went out (A1), `restart(next)` runs. `next` is the
   current options with `development.hmr` flipped; the other `development` fields stay.
4. The restart (`serve.ts`) first awaits `hub.closeAll(1012, "editor restarting")`: every agent
   and tools socket gets a clean close 1012 instead of a dropped socket (1006), and the stop
   waits until Bun reported the closes, at most 500 ms, so the close frames go out. Then it stops the
   current server with its open connections, waiting at most 500 ms. When `next` has HMR on, it
   then waits until Bun's bundler is idle, at most 5 s (D-57, below). Then it serves `next` on the
   same port. A bin started with `--port 0` keeps its port.
5. The hub plugin is not stopped. The token and `.moku/editor.json` stay. The tools page's link
   and the game's bridge log the 1012 close at info and reconnect: link retries after 1 s, the
   bridge fetches `hello` again. The MCP bridge (`moku-editor mcp`) reconnects too and keeps its
   door tools (see MCP: Which bin, Door tools).
6. Success logs `pages:hot-reload-switched { hmr }`.
7. A failure, such as a port taken in between, logs `pages:hot-reload-restart-failed`. The old
   state is published again and the old options are served again. A failure of that logs
   `pages:hot-reload-serve-again-failed`.

The game page has to load again to gain or drop Bun's HMR client (`/_bun/client`). workspace
reloads the game frame with its state after an accepted switch (workspace README, Hot reload).
The MCP bridge switches through the same route (`moku_hot_reload`, see MCP bridge); it reloads no
game page, so `moku_reload` follows it.

The wait for Bun's bundler (D-57) guards against a deadlock seen on Bun 1.3.14. The floor is now
Bun 1.4.2 (D-58): the deadlock did not reproduce there in 241 runs, and the wait stays in the code
as a guard. What was seen on 1.3.14:

- A server without HMR rebundles the page on every page request, on Bun's bundler thread. The
  dev server bundles on the main thread.
- When both bundles run at once, both wait on one wait group of Bun's thread pool and the main
  thread is never woken. The bin then answers nothing, not even SIGINT or SIGTERM. Sometimes Bun
  crashes instead.
- A page request that still reaches the server without HMR during the switch to on sets this up.
- So before a server with HMR starts, `waitForBundler` (`serve.ts`) runs an empty `Bun.build`
  that lives in memory. Bun queues it on the same bundler thread, so it ends only after a
  rebundle still in flight. It takes about 2 ms when the bundler is idle.
- The wait is bounded to `BUNDLER_IDLE_MS`, 5 s. A wait that is cut or that fails prints one
  warning (`[moku-editor] Bun's bundler was still busy after 5000 ms: …` or `[moku-editor] the
  wait for Bun's bundler failed (…): …`) and the restart goes on.
- It does not run before a server without HMR: there the empty build could itself run next to a
  bundle of the stopped dev server.
- The wait stays on Bun 1.4.2 (D-58): no Bun release note names a fix for the deadlock, and the
  wait costs about 2 ms.

Measured 2026-10-09 on Bun 1.3.14 with the real bin and a page bundle of 10.8 MB, the page asked
for right after each `POST P/hmr`: without the wait 15 of 20 bins froze, with it 0 of 40. On Bun
1.4.2 the deadlock did not reproduce in 241 runs.

| `setHotReload(on)` | Answer | What happens |
|---|---|---|
| Owner `"server"` | false | Nothing. The state is published unchanged. |
| The bin, `on` equals `hmr` | true | Nothing. The state is published. |
| The bin with its restart, `on` differs | true | The switch above. |
| The bin without a restart (`attachServer` with one argument) | false | `pages:hot-reload-read-only` at info. The state stays. |

History: why the switch restarts the server. **Spike, Bun 1.3.14: `server.reload` does not
switch HMR.** Verified with a real Chromium page on a `Bun.serve` with an HTML route:

| Start | `server.reload({ ...options, development: { hmr } })` | Result |
|---|---|---|
| `hmr: false` | `hmr: true` | The page keeps the production bundle: no `/_bun/client` script, `/_bun/hmr` refuses the socket, a save does not reload. |
| `hmr: true` | `hmr: false` | The page keeps the HMR client; a save still reloads the page, also after a manual page reload. |

Spike 2026-10-05: `await server.stop(true)`, then `Bun.serve({ ...options, development: { hmr:
!hmr, console: true } })` on the same port works. The page HTML gains or loses `/_bun/client`.
The bin integration test flips it twice and checks both.

| `hotReload()` | When |
|---|---|
| `{ hmr: true, owner: "bin" }` | The moku-editor bin (it passes `development: { hmr: true, console: true }`). |
| `{ hmr: false, owner: "bin" }` | The moku-editor bin started with `--no-hmr` (it passes `development: { hmr: false, console: true }`). |
| `{ hmr, owner: "bin" }` | `attachServer` with other options: `development: true` or an object whose `hmr` is not false is on; `false` or no `development` is off. |
| `{ hmr: false, owner: "server" }` | A game's own `Bun.serve` that never called `attachServer`. |

### Routes

`P = hub.path()` (default `/__editor`). Each handler runs `hub.guard(req, server, mode)` first and returns its refusal. Methods other than GET and HEAD get 405 with `Allow: GET, HEAD` (`P/hmr` also takes POST: `Allow: GET, HEAD, POST`). HEAD keeps the headers and drops the body.

| Route | Guard mode | Answer |
|---|---|---|
| `P` | `navigate` | 308 to `P/`. The query is kept. |
| `P/` | `navigate` | The tools page with the boot tag. 503 when the page is not built, when `index.html` has no `</head>`, or before start. |
| `P/hello` | `same-origin` | `HelloBody` JSON `{ ws, token }`. No CORS headers. 503 before start. |
| `P/hmr` | `same-origin` | GET: `HotReload` JSON `{ hmr, owner }`. POST `{ hmr: boolean }` with `Authorization: Bearer <boot.token>`: 200 with the state. For a switch the bin makes, that is the asked state, and the server restarts after the answer. A refused change (a game's own server) also answers 200: the caller compares `hmr` with the asked value. 401 without the token, 400 for another body (or over 1024 characters), 503 before start. |
| `P/assets/*` | `navigate` | A regular file of `pageDir/assets/`. 404 for an unsafe or missing name. 400 for a malformed escape. |

Headers:

| Route | Header | Value |
|---|---|---|
| `P/` | `content-type` | `text/html; charset=utf-8` |
| `P/` | `cache-control` | `no-store` (the token rotates per start) |
| `P/` | `referrer-policy` | `no-referrer` |
| `P/` | `content-security-policy` | `PAGE_CSP`: the R3 policy, then `frame-ancestors 'none'; base-uri 'none'; form-action 'none'` |
| `P/hello`, `P/hmr` | `content-type`, `cache-control` | `application/json; charset=utf-8`, `no-store` |
| `P/assets/*` | `cache-control` | `public, max-age=31536000, immutable` (names are hashed) |
| all | `x-content-type-options` | `nosniff` |

`PAGE_CSP` (exported from `routes.ts`):

```
default-src 'self'; script-src 'self'; worker-src 'self' blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
```

### Boot tag

On each page request `buildBoot` makes a `ToolsBoot` and `injectBoot` puts it before the first `</head>` as `<script type="application/json" id="moku-editor-boot">`. It also writes the escaped `title` into the first `<title>`.

| Key | Value |
|---|---|
| `v` | `1` |
| `ws` | `ws://<Host><P>/ws`, no query |
| `token` | `hub.token()` |
| `path` | `hub.path()` |
| `title`, `editorUrl`, `gameUrl` | From the config |
| `root` | `files.root()` |

`safeJson` escapes `<`, `>`, `&`, U+2028 and U+2029, so no value can close the script tag. `escapeHtml` escapes `& < > " '`. The token appears only in this tag and in the `hello` body.

### Asset names and types

An asset name must match `[\w.-]` segments joined by `/`. No segment may start with `.`. `contentType` (`mime.ts`) maps `js mjs css map json html svg png jpg jpeg webp woff2 woff wasm txt md`. Text types get `; charset=utf-8`. Anything else is `application/octet-stream`.

## Events

| Kind | Name | Payload | When |
|---|---|---|---|
| Emits | none | | |
| Hooks | `collector:session` (the collector's per-plugin event, visible through `depends`) | `CollectorSessionEvent` | After `attachPerf` only: `perfLiveLines` per log, the STALE line through `output.warn`, the others through `output.line`. |

Log lines (not events):

| Level | Name | Data | When |
|---|---|---|---|
| warn | `pages:not-built` | `{ tried }` | `onInit` found no candidate folder with `index.html`. |
| info | `pages:hot-reload` | `{ hmr, owner }` | `attachServer`. |
| info | `pages:hot-reload-switched` | `{ hmr }` | The bin's server restarted with the asked HMR. |
| info | `pages:hot-reload-read-only` | `{ hmr }` | A change asked of a bin attached without a restart; `hmr` stays. |
| error | `pages:hot-reload-restart-failed` | `{ hmr, message }` | The restart with the asked HMR failed. The old state is published again. |
| error | `pages:hot-reload-serve-again-failed` | `{ hmr, message }` | Serving the old options again failed too. |
| error | `pages:not-built` | `{ pageDir }` | First `P/` request with no readable template. Once per app. |

## Dependencies

| Kind | Value |
|---|---|
| `depends` | `[filesPlugin, hubPlugin, collectorPlugin]` |
| `filesPlugin` | `root()` for `ToolsBoot.root`; `engine()` for the STALE line of the live hook |
| `collectorPlugin` | Only to see its per-plugin `collector:session` (spec/07 §5). A server composition with pages must hold the collector before pages; the server defaults do (`files, hub, collector, pages`). |
| `collector/report` (pure) | `parsePerfLog`, `summarize`, `compare`, `summaryText`, `compareText`, `isPerfLog`, `groupThousands` for `perf summary`, `perf compare` and the stop summary |
| `hubPlugin` | `addRoutes` (in `onInit`), `guard`, `path`, `token`, `publish` |
| Global events | none |
| Protocol types | `ToolsBoot`, `HelloBody`, `HotReload` from `registry/protocol` |
| Engine page (bin) | `preparePage` and `watchKeys` of `@moku-labs/game/cli` (game `>= 0.13.1`, D-54), imported once from the game root at run time; the source imports only their types |

## Usage

```ts
import { createApp } from "@moku-labs/editor/server";
import index from "./index.html";

const editor = createApp({
  pluginConfigs: {
    files: { root: `${import.meta.dir}/..` },
    pages: { editorUrl: "cursor://file/{path}:{line}" }
  }
});
await editor.start();
Bun.serve(editor.hub.serve({ port: 3000, routes: { "/": index } }));
// tools page: http://127.0.0.1:3000/__editor/
```

## Tools page

Source in `page/`:

| File | Role |
|---|---|
| `index.html` | Bare shell with `[data-editor-root]`. No inline style or script. |
| `index.css` | CSS entry. Imports `workspace/styles/index.css`, then every view sheet in `layer(components)`. No rule of its own. |
| `main.tsx` | `createApp({})` from `tools`, `await editor.start()`, then `editor.workspace.mount(root)`. On a throw it writes the message into the root and sets `data-editor-fatal`. |

`bun run build:tools` runs `scripts/build-tools.ts [--outdir dir]`. It bundles `page/index.html` with `Bun.build` into `dist/tools/`. Bun would inline the woff2 fonts as data URLs, which the CSP refuses. So the script marks `*.woff2` external and copies the fonts into `assets/` with hashed names. Then it runs the layout checks: `index.html` at the root, every other file under `assets/`, `</head>` present, every `src`/`href` starts with `./assets/`, one stylesheet, at least one woff2. `bun run build` runs tsdown, then `build:tools`.

## Bin

```
moku-editor [--root DIR] [--preload FILE]… [--serve-plugin FILE]… [--port 3000] [--no-hmr] [--packed]
moku-editor <game-html> [--port 3000] [--root .] [--no-hmr] [--packed] [--help]
moku-editor mcp [<game-html>] [--port N] [--root DIR] [--no-hmr] [--packed]
moku-editor mcp-config [<game-html>] [--port N]
moku-editor e2e -c <playwright config> [playwright args…]
moku-editor perf [--lan] [--port 47600] [--out DIR] [--every 10] [--no-ui]
moku-editor perf mark "<label>" | perf summary <log.jsonl> | perf compare <a.jsonl> <b.jsonl>
```

`package.json` maps `moku-editor` to `./dist/bin.mjs` (from `bin.ts`). Bun only.

| Flag | Short | Default | Rule |
|---|---|---|---|
| `--port` | `-p` | `3000` | Digits, 0 to 65535. `0` picks a free port. |
| `--root` | `-r` | `.` | Project root the editor reads and writes; the moku-game folder of the engine page. Not empty. |
| `--no-hmr` | | hot reload on | Serves the game without Bun HMR. Takes no value. |
| `--packed` | | loose files | Serves what `moku-game pack` wrote to `dist/assets`, with no keys watch (see Packed mode). Takes no value. |
| `--device` | | `ANDROID_SERIAL`, else none | The one phone by wire (an `adb devices` serial): `collector.device`, the only phone that gets `adb reverse` (E13). Kept for the re-spawned bin and for the bin `mcp` starts; `perf` takes it too. No flag and no `ANDROID_SERIAL`: no phone by wire reaches the editor. A value that is not a serial is an argument error. |
| `--preload` | | none | A file Bun preloads in the serving process. Repeatable, kept in order. Engine page only. |
| `--serve-plugin` | | none | A Bun plugin the engine page bundles with, after the engine's hot plugin. Repeatable, kept in order. Engine page only. |
| `--help` | `-h` | | Prints usage, exit 0. |

The positional is optional: at most one file ending in `.html`. Without it the bin serves the engine page (see Engine page). `--preload` and `--serve-plugin` with an html file are an error: "--preload and --serve-plugin need the engine page: drop the html file". Paths stay as given; the bin resolves them against the cwd. Unknown flags are errors, so there is no `--host`. The server always binds 127.0.0.1.

### Engine page

A game written for `moku-game` (a folder with `index.ts` and `config.ts`, no `web/`) runs with `moku-editor --root <game>` and no html (`runEngine` in `cli.ts`, `engine-page.ts`, B5). The game needs no `web/index.html`, no dev entry, no `[serve.static]` in its own `bunfig.toml`, no agent wiring and no `moku-game keys` run: the bin keeps `generated/` fresh with the engine's keys watch (step 5).

1. First the real process. Without it (`deps.reexec`, unit seams) the bin prints "[moku-editor] the engine page needs the real process: pass the game HTML file" and exits 1. Then the folder: `rootPath = resolve(cwd, root)`. A folder without `index.ts` or `config.ts` prints "[moku-editor] <root> has no index.ts and config.ts: pass the game HTML file, or run in a moku-game folder" and exits 2.
2. The bin imports `@moku-labs/game/cli` as the game root resolves it (`Bun.resolveSync`), never from the editor's own `node_modules`. The one import gives `preparePage` and `watchKeys`, and both are required (D-54, no feature detection). When it does not resolve, or has no `preparePage` (before 0.10.0) or no `watchKeys` (before 0.13.1): "[moku-editor] @moku-labs/game/cli does not resolve from <root>: install @moku-labs/game >=0.13.1 in the game", exit 1.
3. `preparePage(rootPath, { agents: ["@moku-labs/editor/agent/page"], preload, servePlugins })` writes `<root>/.moku/index.html`, `main.ts`, `dev.ts` and `bunfig.toml`. `preload` and `servePlugins` are the flags resolved against the cwd. A throw prints the engine's `[game] …` message as is, exit 1.
4. Editor working tree (D-50): `packageRoot(Bun.main)` is the nearest folder above the bin's real path whose `package.json` is named `@moku-labs/editor` (`dist/bin.mjs` and `src/plugins/pages/bin.ts` both find it). When that folder is not inside `realpath(<root>)/node_modules` and `<packageRoot>/scripts/tree/bundle.ts` exists, that file is appended to `servePlugins` (once). The plugin sends `@moku-labs/editor`, `/agent`, `/agent/page` and `/tools` to the tree's `dist/`, and rewrites the shared imports of those files (engine, Pixi, core, common, preact) to the game's copies when they load (never in `onResolve`: demos#46). The published package has no `scripts/`, so an installed editor never adds it.
5. Keys watch (D-54, D-55): after the page is written, the bin calls `watchKeys(rootPath, { onError })` of the same cli import (`watchEngineKeys` in `engine-page.ts`). It resolves after the engine's first scan, so `generated/` is fresh before the child serves. After that a save of an asset file or of a `strings/<locale>.json` scans again. The engine prints its own lines through its branded console (the scanner's `wrote …` lines of the first scan, then `keys: <file>` per scan); the bin adds nothing. A failed scan, the first one too, does not stop anything: `onError` is one warning per call (`ui.warn` with the engine's message, for example a broken strings JSON) and the bin and the page keep running. A rejection (the engine refuses the game's `config.ts`) prints the engine's `[game] …` message as is, exit 1, and no child is spawned. The watch lives in this bin, the parent, which lives as long as the served game. The child never imports the engine's cli, and the html form never watches keys.
   Page sources watch (F307 b, `dev-watch.ts`): the engine's `main.ts` imports every `.dev.ts` module and every scenario of `tests/scenarios/` by name, so the bin also watches the game folder (recursive `fs.watch`, `CliDeps.watchFolder` in tests). When such a file appears, goes or is saved, outside `node_modules` and the dot folders, it calls `preparePage` again with the same options, 100 ms after the last event. The engine writes only what changed, and Bun reloads the page with the new registry: no restart. A failed rewrite is one warning and the watch goes on. It closes with the keys watch.
6. The bin always re-runs itself (D-51): Bun reads `--config=` only at process start. `reexecEngine` (`reexec.ts`) spawns `[process.execPath, "--config=<root>/.moku/bunfig.toml", Bun.main, <root>/.moku/index.html, "--root", <root>, "--port", <port>]` (plus `--no-hmr`), with `cwd: root`, `MOKU_EDITOR_REEXEC=1`, detached, SIGINT/SIGTERM/SIGHUP forwarded, and exits with the child's code. The keys watch is closed in a `finally` around the child, so it stops when the child ends for any reason: its own exit, a forwarded Ctrl+C or SIGTERM, a crash, a throw of the spawn. A throw of `close()` is one warning and the child's code is still the exit code.
   Before the spawn this bin has no signal handlers of its own: `main` installs the early ones only for an html file. A SIGINT or SIGTERM while the page is written or the first scan runs takes the default action and ends the process at once, exit 130 (SIGINT) or 143 (SIGTERM). No child is spawned. The keys watch lives in this process, so it ends with it. The forwarders go on in the same tick as the spawn, so no signal falls between the two.
7. The child serves `<root>/.moku/index.html` as any re-spawned bin (the html path below): the engine's hot plugin, `[serve.static]`, the dev define and the preloads come from that bunfig. The static fallback refuses dot segments, so `.moku/` is never served as files; the page is the `/` route bundle. The discovery file's `html` is `<root>/.moku/index.html`.

### Packed mode

`--packed` serves what `moku-game pack` wrote to `dist/assets`, the same rules as `moku-game dev --packed` in the engine (F128). A game with thousands of loose files waits for each one on the GPU; the pack loads them as a few pages.

| What | With `--packed` |
|---|---|
| `/manifest.json` | `dist/assets/manifest.json`, never `generated/manifest.json`. |
| Other paths | From `dist/assets` only, by the same rules as the game root (`static.ts`). A loose file of the game answers 404. |
| Keys watch | Not started (`runEngine`). `generated/` stays as it is. |
| No pack | With no `dist/assets/manifest.json` the bin prints `[moku-editor] no packed build in "<root>/dist/assets".` and `Run "moku-game pack" first.`, exits 1 and writes no page. |
| Re-runs | Both `reexecEngine` and `reexecBin` hand the flag to the child. |
| Code | Still served live: Bun hot reload works as usual. Only assets come from the pack. |

The cost: new art shows only after `moku-game pack`; the bin says so when it starts. The tools page, the project index and every door keep reading the game root. `mcp --packed` hands the flag to the bin the bridge starts; a bin that already runs keeps the mode it has.

### bunfig.toml of the game root

The `bunfig.toml` of the game root is honoured. Hot swap needs `[serve.static] plugins = ["@moku-labs/game/hot"]` in it.

Bun reads `[serve.static] plugins` once, at process start, from the `bunfig.toml` in the process cwd. `process.chdir` comes too late (spike, Bun 1.3.14). So the bin re-spawns itself in the root (`reexec.ts`):

| Rule | Value |
|---|---|
| When | `run` only. The root's `bunfig.toml` has a `[serve.static]` table, and the cwd is another folder (real paths compared). |
| Child | The same bin (`[process.execPath, Bun.main]`) with absolute html and root, the same port, and `--no-hmr` when hot reload is off. `cwd` is the root. stdio is inherited. |
| Loop guard | The child gets `MOKU_EDITOR_REEXEC=1` and never re-spawns. |
| Signals | The parent forwards SIGINT, SIGTERM and SIGHUP. The child runs in its own process group, so a terminal Ctrl+C reaches it once. |
| Exit | The parent exits with the child's code. |
| Orphan | A parent killed by SIGKILL forwards nothing. The child reads `process.ppid` every second by default (an unref'd timer). Once it changed, the child stops gracefully (discovery file, editor, game server), prints "stopped" and exits 0. |
| Orphan check | The child compares with the parent pid it read at process start, so a parent that died while the child started is seen on the first check. `MOKU_EDITOR_PARENT_CHECK_MS` sets the period in ms (a positive integer, default 1000). |
| Discovery | The child writes `.moku/editor.json`, so `pid` is the child's. |

Started from the game root, or from the MCP launcher (it spawns with `cwd: root`), the bin serves itself as before.

### Subcommands

A first positional `mcp` or `mcp-config` picks a subcommand (`args.ts`). Anywhere else it is a second positional and an error. A first word `e2e` picks `e2e` before any other check, so its `--help` goes to Playwright. A first word `perf` picks the perf CLI right after, before the global `--help` scan and the strict parse (its switches are not the serving bin's; see "The perf CLI").

| Subcommand | `BinArgs` | What it does |
|---|---|---|
| `mcp [<game-html>] [--port N] [--root DIR] [--no-hmr] [--packed]` | `{ kind: "mcp", html?, port?, root, hmr, packed? }` | The stdio MCP server for Claude Code (`mcp/`). A live `.moku/editor.json` under `root` (default `.`) wins; `html`, `port`, `hmr` and `packed` only feed the bin it starts when none runs. Without an html, a moku-game `root` (`index.ts` and `config.ts`) gets the engine page (D-63). `port` is absent unless `--port` is given. |
| `mcp-config [<game-html>] [--port N]` | `{ kind: "mcp-config", html?, port? }` | Prints the `.mcp.json` snippet, a blank line and the `claude mcp add` line to stdout, verbatim, then exits 0. `--root`, `--no-hmr`, `--packed` and `--device` are errors here. |
| `e2e -c <playwright config> [playwright args…]` | `{ kind: "e2e", config, rest }` | `e2e.ts`, D-52, D-53: one Playwright process, so one fresh editor bin, per project and spec file, because Bun's dev server degrades after many hot reloads in one process. The plan comes from `bun x playwright test -c <config> --list --reporter=json --pass-with-no-tests <files> --project=<p>… <other> <listOnly>` (`listPlan`: projects in config order, files in list order, unnamed projects skipped), so the user's `--project`, files and `-g` narrow it. Each pair runs as `--project=<name> ^<rootDir>/<file>$ --pass-with-no-tests <other> <reporters>` (`fileFilter`, escaped, `/` separators) with `PORT` = `PORT` (else 4417) + its index, one after another, all of them. `splitRest` sorts the words: `--project X Y…` (variadic, up to the next `-` word or a path-like word, which is a file: a `/`, or `.ts`, `.tsx`, `.js`, `.mjs` at the end; so a project named like a path needs `--project=X`) or `--project=X`; files (a word not starting with `-` and not a flag's value); `--reporter` / `--add-reporter` (runs only); `--shard` / `--last-failed` (list only); the rest. After each run `ui.info("<project> · <file> · passed|failed (code N) · <s> s")`, at the end `ui.info("e2e: <n> runs · <failed> failed · <s> s")`. A failed run's line and a failing summary print as errors; a warning names the tests of an unnamed project that did not run. A `--list`, an empty plan or no named project runs once as given. Lock (`fileLock(cwd)`, seam `E2eDeps.lock`): before the CI install a run creates `.moku/e2e.lock` in the cwd with its pid (`wx`); while a live pid (`process.kill(pid, 0)`) holds it: "[moku-editor] another e2e run (pid N) holds .moku/e2e.lock: wait for it, or delete the file when no run is left", exit 1, nothing runs; a dead or unreadable pid is taken over; the file goes in a `finally`, only while it holds this pid; a `--list` takes no lock. `CI=true` installs Chromium first. Only `-c` / `--config` is read (missing: "[moku-editor] e2e needs the Playwright config: -c <file>", exit 2); exit: the first failing code, 1 when the list fails ("[moku-editor] could not list the tests of <config>: <reason>"), else 0. |

Both take at most one `.html` positional and the same `--port` rule. Both refuse `--preload` and `--serve-plugin`: "--preload and --serve-plugin belong to the serving bin". `mcp-config` writes only what was given:

```
$ moku-editor mcp-config web/index.html
{
  "mcpServers": {
    "moku-editor": {
      "type": "stdio",
      "command": "bunx",
      "args": [
        "moku-editor",
        "mcp",
        "web/index.html"
      ]
    }
  }
}

claude mcp add moku-editor -- bunx moku-editor mcp web/index.html
```

The shell line single-quotes a word with a space or a quote (`mcp-config.ts`). A committed `.mcp.json` names no port (F185): the bridge finds the editor of its folder on any port, so one file serves every git worktree.

### Discovery file

After `Bun.serve` the bin writes `<root>/.moku/editor.json` (`discovery.ts`). The MCP bridge reads it to find the running editor.

```json
{ "version": 1, "pid": 4242, "port": 3000, "url": "http://127.0.0.1:3000", "ws": "ws://127.0.0.1:3000/__editor/ws", "token": "<hub token>", "root": "/abs/game", "html": "/abs/game/web/index.html", "startedAt": 1759600000000 }
```

| Rule | Value |
|---|---|
| Type | `EditorDiscovery` (`types.ts`) |
| Mode | `0600`. It holds the hub token. Never printed or logged. |
| Write | `.moku/` created when missing, a fresh temp file `editor.json.<pid>.tmp`, then a rename. A reader never sees half a file. |
| Removed | On stop (SIGINT, SIGTERM) before the editor stops, and in a process `exit` listener. Only when the file still carries this pid: a newer bin's file stays. |
| Write fails | One warning `[moku-editor] could not write .moku/editor.json: <reason>`. The bin keeps serving. |
| Served | No. The static fetch answers 404 for a segment starting with `.`. |

A bin killed with SIGKILL leaves the file behind. The bridge treats a dead pid as no bin.

### MCP bridge (`mcp/`)

`moku-editor mcp` is the stdio MCP server Claude Code starts (D-31). It is a separate process, not a plugin: plain modules that use only `registry/protocol`, `../discovery`, `../types`, `package.json`, `@moku-labs/common/cli` (stderr console) and Bun/node built-ins. It is a hub **tools client**, like the tools page, so the hub picks the session, checks ids and inputs and keeps the files sandbox (D-09) exactly as for the page.

| File | Role |
|---|---|
| `bridge.ts` | `runBridge(args)`: stdin to the dispatcher until stdin ends or a SIGINT or SIGTERM arrives, then the same teardown. Exit code 0. |
| `rpc.ts` | Newline-delimited JSON-RPC 2.0. stdout carries only protocol frames; logs go to stderr. |
| `server.ts` | `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, `logging/setLevel`, `notifications/cancelled`. An `initialize` hands the MCP client's name to the editor link (`identify`): `clientInfo.title` when it has text (Claude Code: `"Claude Code"`), else `clientInfo.name`. |
| `hub-client.ts` | `${ws}?token=…&kind=tools` with `Origin: http://127.0.0.1:<port>`. Sessions, heartbeats, the last `hotReload` and `project` the hub published (it replays both to a new connection right after `sessions`), game, files and editor requests, `watch`/`value`/`unwatch`, and `identify(name)`: the editor-channel notification `client { name }` that names the MCP client to the hub, which stamps it on the bridge's runs (`from: "mcp"`, `client`). The bridge is a plain tools client, never `role=page`. |
| `discovery.ts` | Reads `.moku/editor.json`; `process.kill(pid, 0)` tells a live bin from a stale file. |
| `launcher.ts` | Starts `moku-editor <html> --port <port> --root <root> [--no-hmr] [--packed]` detached, output in `.moku/editor.log` (0600), waits at most 15 s for its discovery file. The html `<root>/.moku/index.html` is left out: the engine form `moku-editor --port <port> --root <root> [--no-hmr] [--packed]`. |
| `connection.ts` | The bin side: startup, the reconnect tries after a closed socket (at the close, then 1, 2 and 4 s apart; a connection dropped within 5 s counts as a failed try), start (the engine form in a moku-game root with no html known, D-63), stop only an owned bin. Reports each open and each lost connection (`onConnected`, `onDisconnected`). A connect that opens during the teardown is closed and not reported. `identify(name)` keeps the MCP client's name and tells it to the open connection and to every connection that opens later, so a bin restart does not leave the agent unnamed. |
| `tools.ts` and `*-tools.ts` | The generic tool table. `schema.ts` checks arguments, `results.ts` builds content, `shapes.ts` reads hub answers. `editor-tools.ts` holds `askPage`: the one way a tool asks the editor page (`editor.device`, `editor.show`, `editor.node`) through the hub. |
| `poll.ts` | Bounded polling: `pollFor` (the connection after the bin's restart) and `replayed` (a published value a call that just connected reads at most 300 ms later). |
| `door-tools.ts` | One tool per command door of the selected session (D-35), rebuilt only when the session's `manifestHash` moves (D-37). `follow(client)` listens to the sessions of each hub client the link opens, and starts the 8 s grace again when that client has no session; `unfollow()` starts the 8 s grace. |

Protocol:

| Message | Answer |
|---|---|
| `initialize` | `{ protocolVersion, capabilities: { tools: { listChanged: true }, logging: {} }, serverInfo: { name: "moku-editor", version }, instructions }`. Versions `2025-11-25`, `2025-06-18`, `2025-03-26`: the client's when listed, else `2025-11-25`. No `protocolVersion`: -32602. `instructions` says which tools are generic, which are doors, that the list changes, and which generic tools drive the editor itself or read the project index. |
| `ping`, `logging/setLevel` | `{}` |
| `tools/list` | The generic tools below, then the door tools. The first `tools/list` waits for the door tools at most 3 s; later ones answer at once. |
| `tools/call` | The tool result. No `name` or an unknown tool: -32602. A door tool that is gone: `isError` "`<name>` is gone: the game changed. Call moku_manifest, or moku_run { id }." Bad arguments: an `isError` result naming the argument, so the model can fix the call. |
| An unknown method | -32601. Claude Code 2.1.280 sends `server/discover` (draft protocol 2026-07-28) first and falls back to `initialize` on this answer. |
| A line that is not JSON | -32700 with id `null` |
| A message without id | Never answered. `notifications/cancelled {requestId}` aborts that call (a `moku_wait` unwatches) and drops its answer. Others are ignored. |

The handshake of the installed Claude Code (2.1.280) is recorded in `__tests__/fixtures/claude-discover-probe.json` and `claude-initialize.json` (captured from its stdin during `claude mcp list`): `server/discover`, then `initialize` with `protocolVersion: "2025-11-25"` and id 0, `notifications/initialized`, `tools/list`. `unit/mcp/claude-code.test.ts` replays it.

`serverInfo.version` is the package version, inlined from `package.json` at build time. `notifications/progress` goes out during `moku_wait` and `moku_series` when the request carries `_meta.progressToken`. `notifications/tools/list_changed` goes out only when the door tools change (below), and never before the first `tools/list` was answered: that list already reads the new tools. A change after it but before `notifications/initialized` is kept and sent once right after it.

Which bin:

1. A live `.moku/editor.json` under `--root` (default the working directory) wins, on any port: its port, token and socket URL. A different `--port` prints one stderr line. The file counts only when its `root` is this root, compared through `realpath` (F185): a `.moku/` copied from another checkout is no file, so a worktree never reaches another checkout's editor. Every tool call reads the file again: a bin started after the bridge is found, and when the file names another live pid than the open connection's (a second bin started for the root), the call closes that connection (`a newer moku-editor runs for this folder at <url>` on stderr) and connects to the newer bin; the older bin keeps running, and one the bridge started stays owned.
2. Without one, the bridge starts the bin when it knows a game html: the argv `<html>`, else the html of the last discovery file it saw (a stale one counts), else, in a moku-game folder, the engine page `<root>/.moku/index.html` (D-63). A moku-game folder is a root with `index.ts` and `config.ts`, both files: `isGameFolder` of `../discovery`, the rule of the bin. So `moku-editor mcp --root <game>` with no html and no `.moku/` starts the engine page, at startup and on `moku_start {}`. Port: `--port`, else the last port of this root, else 0, a free port (F185; a fixed 3000 took the main checkout's port from a worktree). The bridge then owns that bin. When the html is exactly `<root>/.moku/index.html` (the engine page, as an engine bin records it), the launcher passes no html: `moku-editor --port <port> --root <root> [--no-hmr]`. The bin then writes the page again and re-runs itself under `--config=<root>/.moku/bunfig.toml` (D-51, see Engine page), so the page keeps the hot plugin. Any other html starts the html form.
3. Without an html, in a root that is no moku-game folder, the bridge prints "no running moku-editor and no game html; waiting for moku_start" and tools answer `isError`: "moku-editor is not running for this folder. Start it here (`bunx moku-editor --root .`, any port) or call moku_start." `moku_status` answers `running: false` with that hint instead. `moku_start {}` answers "moku_start needs the game HTML file.".
4. When the hub socket closes, the bridge reads the discovery file again and reconnects: one try at the close, then at most three more, 1, 2 and 4 s apart (`RECONNECT_WAITS_MS`). They land 0, 1, 3 and 7 s after the close, like the link's. The bin's restart keeps its port closed for up to about 6 s (Hot reload, D-57), so the last try finds it open again. Each try reads the discovery file first. A connection the hub drops within 5 s of opening (`STABLE_MS`) counts as a failed try: the next try waits, and the count starts over only after a connection held 5 s. So a bin that accepts and drops every socket is tried at most four times in 7 s, not in a loop. The tries end with a connection, without a live bin (no try at all when the bin is gone at the close), after the last wait, when `moku_stop` stops the bin, and on stdin end or a signal. A tool call does not wait for the next try: it tries one connect to a live bin, as every later call does; `moku_start` starts one. When a try and a tool call connect at once, the first connection stays and the second is closed. A connect that opens after the teardown began is closed and not followed.

   What stderr says about it (D-59). A failed try prints nothing; its message is kept for the "not running" answer. So a restart that reconnects prints no warning, and tries that end without a connection print exactly one.

   | Event | stderr |
   |---|---|
   | The socket closed and a bin runs | `› moku-editor mcp: the moku-editor connection closed; reconnecting` |
   | The socket closed within 5 s of opening | `› moku-editor mcp: the moku-editor connection closed after less than 5 s` |
   | The socket closed and no bin runs | `› moku-editor mcp: the moku-editor connection closed; no running moku-editor` |
   | A try connected | `› moku-editor mcp: connected to <url>` |
   | The tries ended without a connection | `⚠ [moku-editor] mcp: could not reconnect to moku-editor; the next tool call tries again.`, then `Last attempt: <error>` on the next line |
5. On stdin end, SIGINT or SIGTERM (the same steps): pending calls are aborted, every watch is dropped, the wait before a reconnect try and the grace of the door tools are cleared, the socket closes. An owned bin gets SIGTERM, then SIGKILL after 2 s. A bin the bridge did not start keeps running. The signal handlers stay until the teardown is done, so a second Ctrl+C cannot leave an owned bin behind. After a signal the bridge lets go of stdin, so the process exits 0 even while the client keeps the pipe open. Lines that arrive after a signal are not handled.

Generic tools. Every name starts with `moku_`; every input schema is a closed object (`additionalProperties: false`); every game tool takes an optional `session` (the hub rule picks one otherwise; `choose_session` answers `isError` listing the sessions). Annotations are static (M6): `readOnlyHint: true, openWorldHint: false` for the read-only tools; the others below.

| Tool | Input | Does | Annotations |
|---|---|---|---|
| `moku_status` | `{}` | running, owned, game and tools URLs, port, pid, root, html, hot reload, sessions with heartbeat | read-only |
| `moku_sessions` | `{}` | sessions with `heartbeat { frame, paused, silent }` and `manifestHash` | read-only |
| `moku_manifest` | `{ session? }` | game, page, sources and commands | read-only |
| `moku_read` | `{ id, input?, session? }` | hub `read` | read-only |
| `moku_wait` | `{ id, input?, until?, changedFrom?, timeoutMs? (100–25000, 10000), session? }` | hub `watch` until the value deep-equals `until`, differs from `changedFrom`, or (neither) first changes; `{ timedOut, value, waitedMs }`; always unwatches | read-only |
| `moku_run` | `{ id, input?, session? }` | hub `run`; text `effect: <effect>` then `{ value, frame, state }` | destructive, not idempotent |
| `moku_screenshot` | `{ maxWidth? (64–4096, 1080), key?, format? ("jpeg" \| "png", "jpeg"), session? }` | liveness check, `editor.capture { maxWidth, format, key? }` (`key` crops to that ui element plus 8 px; an unknown key answers the agent's -32602), image and `{ frame, device, key?, maxWidth, kb }` | read-only |
| `moku_series` | `{ frames? (2–12, 6), everyMs? (1–5000, 500), session? }` | liveness check, game ≥ 0.4 check (`game.capture` lists `sheet`), then `editor.sheet { frames, everyMs, maxWidth: 1080, format: "jpeg" }`, or `game.capture { sheet }` at full size when the agent has no `editor.sheet`; one image and `{ frames, everyMs, columns, frame, maxWidth?, kb }` | read-only |
| `moku_reference` | `{ id? ("latest") }` | a reference card and its crop image. Cards are `.moku/captures/<YYYY-MM-DD>/*.md` (day folders, newest day first; other folder names do not count) and the older flat `.moku/captures/*.md`. `"latest"` is the newest card of all by modification time; a name (`.md` optional) is the newest card with that name; a path is that card. The crop link is read next to the card, never from the bin's private files | read-only |
| `moku_selection` | `{ session? }` | hub `editor.selection`: the `SelectionInfo` the editor page published, as JSON, then its `crop` read with `files.readBinary`. The JSON has `edits` when the element has pending style edits: `{ path, from, to }` each, the values the person changed in the Element tab, for the agent to apply in the source. `null` answers "Nothing is selected in the editor."; a selection of another session than the asked one says whose it is | read-only |
| `moku_select` | `{ key?, rect? { x, y, w, h, draw? }, node? (1–256 chars), card? (true) }` | exactly one of `key` (a ui key, `"hud/infoBar"` allowed), `rect` (an area in game page CSS px; `x` and `y` not negative, `w` and `h` at least 1; the `draw` of a `game.locate { target }` answer is ignored) or `node` (a node of the flow graph, such as `main/home`); anything else is an `isError`. `key` and `rect`: hub `editor.select`, relayed to the editor page, which picks like the element picker; the `SelectionInfo` as JSON and its crop. An area with no element is a valid selection: the text starts with the line "No elements in the area.", then the JSON and the area's picture. `node` (D-61): `editor.show { workspace: "flow" }`, then `editor.node { id }`, then `files.find { key: "node:<id>" }`; the text is JSON `{ id, selected, places }` (`selected` is the item the Flow view focused, `places` as `moku_files_find` prints them), with no crop and no card: `card` with `node` is an `isError`. While the project index is off (the published state says so, or `find` answers -32008) no place is asked for and the answer is `{ id, selected }`. The Flow view without a graph yet (-32003 `no_graph`) answers `isError` "the Flow view has no graph yet; try again in a moment". No editor page open: the hub's -32003 `no_editor_page` with the URL to open | not destructive, not idempotent |
| `moku_device` | `{ preset?, orientation? ("portrait" \| "landscape"), folded? }` | hub `editor.device`, relayed to the editor page; only the given fields change, `{}` only reads. Text JSON `DeviceInfo`: `{ preset, orientation, folded, w, h, presets }`, `w` and `h` the game viewport in CSS px after the change, `presets` every device with `id`, `name`, `group`, `kind`, `w`, `h`, `foldable`. An unknown preset is the page's -32602 | not destructive, idempotent |
| `moku_show` | `{ workspace? ("flow" \| "game" \| "render" \| "state" \| "files" \| "console") }` | hub `editor.show`, relayed to the editor page; `{}` only reads. Text JSON `{ workspace, workspaces }` | not destructive, idempotent |
| `moku_files_list` | `{ dir? ("") }` | hub `files.list` without `.moku/editor.json` and `.moku/editor.log` | read-only |
| `moku_files_read` | `{ path }` | `{ path, version }`, then the text | read-only |
| `moku_files_write` | `{ path, text, version? }` | hub `files.write` | destructive, not idempotent |
| `moku_files_find` | `{ key }` (1–512 chars, such as `node:board/merge`, `flow:board`, `jsx:coins`, `textStyle:ui.title`, `style:features/ui/popup.tsx#popupScreen`) | hub `files.find { key }`; the places as JSON, each `{ path, binding?, line, hash, broken? }` (`hash` is the files `version` of the file). No place: the text "No place for <key>.". Index off: the hub's -32008 as `isError` "project index off: <reason>" | read-only |
| `moku_project` | `{ path?, prefix? }` (at most one; both is an `isError`) | the project index the hub published (`editor.project`, kept by the hub client; no request). No argument: `{ state: "on", revision, manifest?, keys, broken, prefixes }`: `keys` the key count, `broken` the files that do not parse with their first error, `prefixes` the key count per prefix (`node:`, `flow:`, `textStyle:`, `style:`). `prefix` (such as `node:`): the keys that start with it, each with its def paths; no such key answers the text "No key starts with <prefix>. The index has <prefixes>."; `jsx` keys never ride the state, so `jsx:` answers the text "jsx keys are not in the index state; use moku_files_find". `path`: `{ defines, uses, broken? }` of that file (`./` and `//` spellings accepted). Index off: `{ state: "off", reason }`. Nothing published yet: the text "moku-editor has not published the project index yet. Call moku_project again in a moment." | read-only |
| `moku_reload` | `{ restore? (true), session? }` | `editor.reload`, then waits at most 15 s for the game to connect again; `{ restored, frame, session, game }`. A -32001 on that run is expected. | not destructive, not idempotent |
| `moku_hot_reload` | `{ on }` | switches Bun HMR of the bin (D-62, below); `{ hmr, owner, restarted }` | not destructive, idempotent |
| `moku_start` | `{ html?, port? }` | starts the bin when none runs; in a moku-game root no html is needed (Which bin, rule 2) | not destructive, idempotent |
| `moku_stop` | `{}` | stops an owned bin; another bin answers `isError` | destructive, idempotent |

Editor requests (D-60). `moku_device`, `moku_show` and the `node` of `moku_select` go to the editor page: the bridge sends `editor.device`, `editor.show` or `editor.node` to the hub, which checks the params and relays them to an editor page (the one that published the selection, else the newest), as it does `editor.select` (D-33). The answer is read with the protocol parser of the method (`parseDeviceInfo`, `parseShowInfo`, `parseNodeInfo`); another shape is `isError` "editor.<method> answered an unexpected value.".

| Hub answer | The tool prints |
|---|---|
| -32003 `no_editor_page` | `isError` with the hub's text: "no editor page is open. Open the editor page: <url>" |
| -32601 (the hub of a bin older than the bridge does not relay the method, or the page has no handler: it was loaded before the bin was updated) | `isError` "moku-editor or its editor page is older than the bridge; restart moku-editor and reload the page". The bridge cannot tell the two apart, so the text names both fixes |
| -32602 (an unknown preset, an unknown node) | `isError` with the page's text |

`moku_hot_reload { on }` (D-62). The switch restarts the bin's server and closes the hub socket (Hot reload, D-32), so it cannot be a hub request: the bridge posts the route itself.

1. The kept `hotReload` state is read (`readHotReload` in `shapes.ts`). A call that just connected waits at most 300 ms for the hub's replay. Owner `"server"`: `isError` "hot reload is owned by the game's server; it cannot be switched". Already `on`: `{ hmr, owner, restarted: false }`, with no POST.
2. `POST <tools page>hmr` (`toolsUrl(bin)` of `game-tools.ts`, such as `http://127.0.0.1:3000/__editor/hmr`) with `Authorization: Bearer <token>` of the discovery file and the JSON body `{ "hmr": <on> }`; at most 5 s, a redirect is not followed.
3. Another status than 200 (401, 400, 503): `isError` "moku-editor answered HTTP <status> to the hot reload switch". A 200 with owner `"server"`: the `isError` of step 1. A 200 that keeps the other value (a bin attached without its restart): `isError` "moku-editor did not switch hot reload: it stays on" (or "off"). An answer the restart cut off counts as sent.
4. The bridge then polls `editor.connected()` every 100 ms, at most 15 s, until a connection opened after the POST carries the asked state (the hub replays it) and stayed the open one for 1.5 s (`SWITCH_SETTLE_MS`). The connection of the POST does not count: the hub published the asked state on it before the restart closed it. A connection that just opened does not count yet: the old server of the restarting bin can still take the bridge's first reconnect try, and drops that socket when it stops, at most about 1 s later (D-57). The bin side reconnects by itself (Which bin, rule 4); the tool connects nothing, since a connect would throw while the port is closed.
5. Back: `{ hmr, owner, restarted: true }`. Not back in time: `isError` "moku-editor did not come back with hot reload on within 15 s; call moku_status" (or "off").

The game page has to load again to gain or drop Bun's HMR client; the tool reloads nothing, so `moku_reload` follows it. The door tools stay across the restart (Door tools, Change).

Door tools (D-35, D-36, D-37). Each command door of the selected session gets its own tool with a typed input schema, so the model does not guess `input` for `moku_run`. Sources stay behind `moku_read`.

| Rule | |
|---|---|
| Name | The id with `.` as `_`: `game.tap` is `game_tap`, `timber.openShop` is `timber_openShop`. Cheat and raw doors carry the effect first: `cheat_game_fill`, `raw_game_restore`. |
| No tool | A name that starts with `moku_` or is longer than 40 characters, an id outside `[A-Za-z0-9._-]`, an input field named `_session` or outside `[A-Za-z0-9_-]{1,64}`, two doors with the same name (both), and the doors the generic tools cover: `game.capture`, `editor.capture`, `editor.sheet`, `editor.series`, `editor.seriesStop`, `editor.reload`. Screenshots go only through `moku_screenshot`: JPEG by default, about 300 KB at most. Each is logged once per hash on stderr; `moku_run` still runs it. |
| Input | One property per field: `string`, `number` (any finite number), `boolean`, and `json` (any JSON). Fields without `?` are required. `_session` routes the call to another session. |
| Run | Hub `run { id, input }` (`input` left out when empty) in the session; the answer reads like `moku_run`: `effect: <effect>`, then `{ value, frame, state }`. |
| Description, annotations | `[<effect>] <title>. Command door <id> of <game>. Same as moku_run { id: "<id>" }.` `read` is read-only; `route` and `cosmetic` are not destructive; `cheat` and `raw` are destructive. Claude Code ignores annotations for permissions, so the name prefix is the guard. |
| Selected session | The one `moku_run` uses without `session`: the only one, else the one embedded. Several without one embedded: no door tools. |
| Change | The hub stamps `manifestHash` (the hash of the commands) on every session. The doors are rebuilt, and `list_changed` sent, only when that hash moves. Without a session, and without a hub connection, the set stays 8 s (`GRACE_MS`). The 8 s count again from each new hub connection that has no session yet: the game page reconnects on its own backoff, and its third try lands 5.6 to 8.4 s after the close, which can be after the bridge is back. A `sessions` list without a session does not start them again. So a reload of the game page and the bin's restart (the Hot reload switch: port closed for up to about 6 s, the bridge's last reconnect try 7 s after the close) change nothing for the same game: no `list_changed`, and the doors run right after. A game that comes back with other commands sends one `list_changed`. A bin that is gone empties the set once, 8 s after the close, with one `list_changed`. A bin that is back without its game empties it once, 8 s after the bridge's reconnect. A bin without `manifestHash` is fetched once per session. A failed manifest fetch keeps the set and settles the wait of the first `tools/list`; the next `sessions` push retries. |

Deny the cheat and raw doors in Claude Code settings:

```json
{ "permissions": { "deny": ["mcp__moku-editor__cheat_*", "mcp__moku-editor__raw_*"] } }
```

A client that does not refresh its list after `list_changed` keeps the old door tools. A door that is gone answers `isError`; `moku_run` runs every door.

Results: a text item first (pretty JSON or a message), then images as `{ type: "image", data, mimeType }`. The `mimeType` follows the data URL the editor answered: `image/jpeg` for the default JPEG pictures (D-34), `image/png` for `format: "png"`. A page that cannot decode or encode the picture (no canvas, such as a headless agent) answers the game's own PNG, and the image item says `image/png`. A screenshot above 300 KB of base64 is taken once more at half its width: half of `maxWidth`, or half of the picture when the picture is narrower (its width is read from the PNG header or the JPEG SOF0/SOF2 frame header). A picture still above 300 KB (the page could not shrink it, or a contact sheet, which is not taken twice) is answered anyway, with `note` giving its size. A contact sheet comes from `editor.sheet`, shrunk in the page to 1080 px wide; an agent without `editor.sheet` (an older capture plugin) gets `game.capture { sheet }` at full size.

Liveness (M7): screenshot and series read the session's heartbeat first. Paused or silent answers `isError` "game paused or hidden at frame N — bring the editor pane to front or resume" instead of a timeout. The heartbeat is the hub's `sessions` readout, kept current by the forwarded `game.heartbeat` notifications.

Safety: `.moku/editor.json` holds the token. The bridge never prints or logs it, hides it and `.moku/editor.log` from `moku_files_list`, and refuses both in `moku_files_read` and `moku_files_write` (any spelling: `./`, `//`, letter case). The token leaves the bridge in two places only, both to the bin on 127.0.0.1: the query of the hub socket and the Authorization header of the `moku_hot_reload` POST. It is in no tool result and on no stderr line; a failed POST prints nothing of the request. There is no network surface: stdio only.

What `main` (`cli.ts`) does:

1. `parseBinArgs(argv)`. Help prints usage. An error prints it and usage. `mcp-config` prints the Claude Code setup and exits 0. `mcp` runs `runBridge(args)`, which catches SIGINT and SIGTERM itself, and exits with its code (0) when stdin ends or a signal arrives.
   A `run` without an html file gets the engine page, starts the engine's keys watch and re-runs the bin under its bunfig; the watch is closed when that child exits (see Engine page). A `run` whose root has a `[serve.static]` bunfig, started elsewhere, re-spawns the bin there and exits with its code (see bunfig.toml of the game root). The steps below run in that child.
2. Imports the game HTML at run time as a Bun HTML bundle.
3. `createApp({ pluginConfigs: { files: { root }, pages: { gameUrl: "/" } } })` and `start()`. Warn and error log lines go to the branded console, and the info line `files:project-on { files, keys, ms }`, so the server log shows the project index is on.
4. `createGameServer(editor.hub.serve(...), editor.hub.closeAll, { warn })` (`serve.ts`) runs `Bun.serve` with `development: { hmr: true, console: true }` (`hmr: false` with `--no-hmr`), the game at `/`, and `createStaticFetch(root, editor.hub.guard)` for every other path. Bun HMR reloads the game page on a save (D-23, superseding D-22); `console: true` forwards the browser console to the terminal over the HMR socket. The game server keeps one mutable current server (A9): a restart closes every editor socket with 1012 `editor restarting`, waits until Bun reported the closes (at most 500 ms), stops it, bounded to 500 ms, waits for Bun's bundler to be idle before a server with HMR (at most 5 s, D-57; a wait that is cut or fails is one `ui.warn` line through `warn`), and serves the next options on the same port. Restarts and the final stop run one after another and always reach the current server.
5. `editor.pages.attachServer(options, next => game.restart(next))`: the bin owns hot reload, `P/hmr` answers `{ hmr: true, owner: "bin" }` (`hmr: false` with `--no-hmr`), every tools page gets the `hotReload` notification, and the Hot reload switch can restart the server (see Hot reload).
6. Writes `.moku/editor.json` (see Discovery file).
7. Prints the Game, Tools and Root lines. The token is never printed.
8. On `SIGINT` or `SIGTERM`, once: removes `.moku/editor.json`, `editor.stop()`, then stops the current game server (after a restart under way) with `stop(true)` bounded to 500 ms, prints `stopped`, exits 0. A restart under way that switches to HMR on can take up to about 6 s more before that stop (D-57: at most 500 ms for the socket closes, 500 ms for the stop and 5 s for Bun's bundler). A signal that lands during steps 2 to 7 is remembered by early handlers (`catchSignalsEarly`, on from the first line of `main`) and runs the same stop once the bin serves, exit 0. Only a `run` with an html file has them. The engine form never serves in this process, so it keeps the default action until its child is spawned (see Engine page).

> **Note: Bun stability.** D-22 saw Bun 1.3.14 crash after about 23 HMR reloads (1.13 GB RSS). D-23 accepts it as a Bun issue: restart the bin when it happens.
>
> **Note: `"sideEffects": false` in a game.** Only without HMR does Bun bundle the page like `Bun.build` and honour the game's `"sideEffects": false`, dropping a bare `import "./x"`. The bin serves with HMR by default, so this applies to the bin with `--no-hmr` and to a game's own server with HMR off: such a page must not declare `"sideEffects": false` in the nearest `package.json`, or must list that file: `"sideEffects": ["./src/x.ts"]`.

`createStaticFetch` (`static.ts`) serves the root's files: `navigate` guard, GET and HEAD only, `cache-control: no-store` (D-56, as the engine's dev server answers them: the new bytes of an edited image show after the one reload the engine asks for), `x-content-type-options: nosniff`. It answers 404 for a NUL, a `\`, a segment starting with `.`, a `node_modules` segment, a missing file, or a real path outside the real root. A malformed escape gets 400. `/manifest.json` answers with `generated/manifest.json` when the game has one (game 0.13+, where `moku-game keys` writes it), else with the root's.

| Exit code | When |
|---|---|
| 0 | Help, `mcp-config`, `mcp` after stdin ended or a SIGINT/SIGTERM, or serving |
| child's code | A bin re-spawned in the game root, or re-run under the engine page's bunfig, ended |
| 130, 143 | The engine form got SIGINT (130) or SIGTERM (143) before its child was spawned: the default signal action, no child, no keys watch left |
| 1 | Runtime error: missing or bad HTML file, start failed, port in use; the engine page could not be written or its keys watch could not start; `--packed` with no pack |
| 2 | Bad arguments; without an html file, a root that is not a moku-game folder |

## The perf CLI

`moku-editor perf` measures phones: it starts the server core (files, hub, collector, pages) without a game, turns on the hub's device mode with the terminal as the pairing prompt, serves the tools page on the device port, prints a live line per phone log and writes one JSONL log per phone. The code lives in `perf/` (its own `__tests__/`); the argv dispatch stays in `args.ts` (`perfArgs`) and `cli.ts` (`startBin`, one branch each). Nothing in `perf/` imports a pages module other than `../types` and the record helpers of `../discovery`.

| Command | `BinArgs` | What it does |
|---|---|---|
| `perf [--lan] [--port 47600] [--out DIR] [--every 10] [--no-ui]` | `{ kind: "perf", lan, port, out, every, ui }` | `runPerf` (`perf/run.ts`). Runs until Ctrl+C. |
| `perf mark "<label>"` | `{ kind: "perf-mark", label }` | `perfMark` (`perf/mark.ts`): from a second terminal, a mark into every live log of the running perf. |
| `perf summary <log>` | `{ kind: "perf-summary", log }` | `perfSummary` (`perf/report.ts`): the `summaryText` table of a finished log. Starts nothing. |
| `perf compare <a> <b>` | `{ kind: "perf-compare", a, b }` | `perfCompare`: the `compareText` rows by screen and rate, then one warning that counts the screens that got worse by 10 % or more (exit 0). |

### Switches and their plugin fields

Every switch is a field of the plugin that owns it, mapped by one pure function `perfConfigOf` (`perf/plugin-configs.ts`); `--device` (else `ANDROID_SERIAL`) maps onto `collector.device`, the one phone by wire the collector reverses (E13). `PerfDeps.extraConfig` merges over them one plugin at a time (`mergePluginConfigs`: a field of the extra config wins, the others stay).

| Switch | Default | Rule | Plugin field |
|---|---|---|---|
| `--lan` | off | boolean | `hub.deviceLan` |
| `--port`, `-p` | `47600` | digits, 0 to 65535 (`0` = random, for tests) | `hub.devicePort` |
| `--out`, `-o` | `.moku/perf` | not empty | `collector.out` |
| `--every` | `10` | integer 1 to 3600 (seconds between adb readings) | `collector.everyS` |
| `--no-ui` | tools page on | boolean | `pages.toolsPage` |
| (none) | | | `files.root` (the cwd), `files.project: false` (no file watching while a phone is measured), `collector.appId` (`native.identifier` of the game's `config.ts`, left out when there is none) |

Every argument error is two lines, the second the fix, printed with the usage, exit 2: `perf mark needs one label of 1-200 characters.`, `perf summary needs one log file.`, `perf compare needs two log files.`, `perf takes no file here.` (`Did you mean moku-editor perf summary <log>?`), and the range errors of `--port`, `--every`, `--out`. `--help` or `-h` anywhere after `perf` prints the usage.

### What a run prints

The ready block after `listenDevices` (the token is never printed):

```
▟▙ moku editor  perf
┌────────────────────────────────────────────────────────────┐
│ Phones  127.0.0.1:47600 · adb reverse every 2 s            │
│ LAN     192.168.1.5:47600 · a phone pairs by its code      │   (only with --lan)
│ Tools   http://127.0.0.1:47600/__editor/#render            │   (not with --no-ui)
│ Logs    /game/.moku/perf                                   │
│ Engine  0.14.12+9c41e0                                     │
└────────────────────────────────────────────────────────────┘
› Waiting for a phone: a debug build dials 127.0.0.1:47600 (moku-game build --debug).
› No app id: gfx lines are off. Set native.identifier in config.ts or pluginConfigs.collector.appId.   (only without one)
› Ctrl+C to stop
```

`/` of the device port answers the no-game page (`perf/home.ts`): a sentence, `default-src 'none'`, no cache.

The live lines (`perfLiveLines`, `perf/live.ts`, through `attachPerf` and the `collector:session` hook; the memory of each log is `state.perf.seen`):

| When | Line |
|---|---|
| First event of a log, or its engine or build changed | `◉ SM-A266B · webgpu · engine 0.14.12+9c41e0 · build debug-20261014T160000Z · adb 127.0.0.1` and `  ● REC → .moku/perf/perf-20261014-1532-sm-a266b.jsonl` |
| The phone's engine differs from `files.engine().id` (both known, neither `unknown`) | one warning per log and engine pair: `STALE: SM-A266B runs engine 0.14.12+9c41e0, this computer has 0.14.13+1ab7f2 · rebuild the game so the logs match` |
| `live` with a digest: at most every 5 s per log, at once when its path or rate changed | `  garden/boss  @60  54 fps  p90 18.2  gpu 6.1  spikes 2 (upload, gc?)  38.0 °C  · 1 840 lines` (`@rate` left out when unknown, `—` for a null value, the heat only with a reading, ` · 12 lost` when lines were lost) |
| `away` | `  ○ SM-A266B left · 1 840 lines kept, the log continues when it comes back` |
| `done` | `  ■ SM-A266B · 1 840 lines → .moku/perf/perf-20261014-1532-sm-a266b.jsonl` |

No cursor movement: the lines interleave safely with the pairing prompt and log warnings. The app log goes through `perfSink` (`perf/log.ts`): warnings and errors as `event JSON`; `hub:paired`, `hub:pair-refused`, `hub:pair-busy`, `collector:reversed`, `collector:adb-missing` and `collector:adb-ambiguous` as sentences (`✓ SM-A266B linked over adb`); every other info and debug entry is dropped. Each printed field is narrowed by type and passes `cleanText` (the adb serial too); a missing field is left out, never printed as `undefined`. `perf summary` and `perf compare` say `<log> does not exist` only for a missing file (ENOENT); another read error prints its own message with the same fix line. The closing compare warning names each screen through `cleanText`.

### The stop

Ctrl+C runs the stop once (`main` owns the signals of a perf run from the start, so a Ctrl+C during the start is not lost): `.moku/perf.json` goes first; then `hub.stopDevices()` → `collector.settled()` → `editor.stop()`. Device mode stops while the app still runs, so the collector marks every log done; `collector.settled()` resolves once each log's `done` event went out from its close queue and the hook printed its `■` line (teardown has no emit, spec/08 §2); then `editor.stop()` flushes and closes the files. `editor.stop()` runs in a `finally`: a failed device stop still stops the editor (the error goes to the bin's stop handler). Then each log with lines prints `log <file> · <lines> lines` and its summary table (a log that cannot be read is one warning).

### `.moku/perf.json`

`perf/discovery.ts`: `{ version: 1, pid, port, path, token, lan, startedAt }`, mode 0600, written through a temp file and a rename (the record helpers of `discovery.ts`), removed on stop and on process exit, only while it holds this pid. It holds the hub token: never printed or logged. A failed write is one warning (without the token) and the run goes on. `perf mark` reads it, checks the pid is alive, and posts the label to `http://127.0.0.1:<port><path>/perf/mark` (the collector's route) with `authorization: Bearer <token>`. A file another process wrote must not steer that request: `readPerfDiscovery` takes only a whole `port` 1–65535 and a `path` matching `^/[A-Za-z0-9._~/-]*$` (else it is "no run"), and the URL is built with `new URL(path + "/perf/mark", "http://127.0.0.1:<port>")` and refused unless its hostname is `127.0.0.1` (a path such as `//host` would leave it): `[moku-editor] .moku/perf.json points at <host>, not this computer.` and `  Delete .moku/perf.json and start moku-editor perf again.`, exit 1, no request. Answers: 200 prints `✓ mark "boss" in N log(s)` (with no live phone a warning, exit 0); 401 is `The running perf has another token.` (exit 1); no file or a dead pid is `No moku-editor perf runs in this folder.` (exit 1); any other answer prints its status and at most 120 characters of the body on one line (whitespace collapsed, control and bidi characters dropped by `cleanText`), then `  Check that moku-editor perf still runs.` (exit 1). `perf` never touches `.moku/editor.json`, so the MCP bridge never mistakes a perf run for a served game.

### The pairing prompt and `node:readline`

A LAN phone links only when the person types the 4-digit code its screen shows, or without a question when its debug build was made on this computer with `--editor` (the hub's link key; printed `✓ SM-A266B linked over lan by its build key`). The question (`pairPrompt`, `perf/prompt.ts`): `◆ SM-A266B at 192.168.1.23 (lan) asks to link · engine 0.14.12+9c41e0`, then `  Type the 4-digit code on its screen (Enter refuses): `. The engine prints only when it looks like an engine id (`^\d+\.\d+\.\d+(\+[0-9a-f]+)?$`) or is `unknown`; any other text is left out. A phone whose model, engine or build contains the code is refused at once, without a question (`✗ refused <model>`): a phone that prints its own code into what the prompt shows would get the person to type it. Another code or an empty Enter refuses; a question cut by the pairing's signal (the phone left, the 60 s ran out, device mode stopped) prints `  (the phone left or the wait ran out)` and refuses. An adb phone under the default `pairing: "lan"` is never asked. The hub asks one phone at a time, so prompts never interleave.

`PerfDeps.ask` is the only place the perf CLI reads the terminal. `@moku-labs/common/cli` 0.3.10 has no text prompt (`createBrandPrompts()` offers only y/N `confirm` and `select`, neither takes an `AbortSignal`, and y/N cannot carry the code), so `processPerfDeps().ask` (`perf/deps.ts`) uses `node:readline/promises` per question with `rl.question(text, { signal })` and forwards a Ctrl+C typed during the question to the bin's handler. This is the known MC1 exception of decisions.md "Pairing code prompt uses node:readline behind one `ask` seam"; when `@moku-labs/common` ships a text prompt with an `AbortSignal`, only `ask` changes.

## Integration notes

| Plugin | Note |
|---|---|
| `hub` | Routes must be added in `onInit`. `hub.serve()` freezes routes after `start()`. `hub` never requires `pages`. |
| `files` | `files.root()` is the absolute real root carried in `ToolsBoot.root` for `editorUrl`. |
| `link` (tools core) | Reads the tag with its `boot` selector `"#moku-editor-boot"` and exposes it as `link.boot()`. Appends `?token=&kind=tools` to `ws`. |
| `bridge` (agent core) | Fetches `hello` (its config default `"/__editor/hello"`) from the same origin. A cross-site request gets 403 from the guard. Keeps the game state across Bun's reload. |
| `link` (hot reload) | `link.hotReload()` mirrors the published state; `link.setHotReload(on)` POSTs `P/hmr` with the boot token. When the restart cuts the answer off, it waits for the reconnect to deliver the state (A1). |
| `workspace` | Mounted by `page/main.tsx` after `start()`, not in its own `onStart`. |

## Limits

- Engine page and MCP: the discovery file's `html` is `<root>/.moku/index.html`. When that bin is gone, the MCP launcher starts the engine form again (see Which bin). `--preload` and `--serve-plugin` are not in the discovery file and `moku-editor mcp` refuses both, so an engine page the bridge starts runs without them.
- The page must be built first. In a source checkout without `dist/tools`, `P/` answers 503 "tools page not built · run bun run build:tools".
- The template is read once per app. A rebuild needs a restart.
- `gameUrl` must be same-origin. The game's bridge fetches `hello` from this server.
- The bin serves one game HTML file at `/` and binds 127.0.0.1 only.
- Hot reload is switched by restarting the bin's server (D-32): every socket closes with 1012 and reconnects within about a second, and the game page has to load again. A game's own server cannot be switched.
- Bun 1.3.14 froze its main thread, or crashed, when the page rebundle of a server without HMR and the first bundle of the dev server ran at once. The restart guards against it: before it serves with HMR it waits until Bun's bundler is idle, at most 5 s (D-57, see Hot reload). On Bun 1.4.2, the floor since D-58, the freeze did not reproduce in 241 runs; the wait stays. Not covered: a rebundle that takes longer than 5 s, and a switch to off while the dev server is still bundling. A frozen bin needs `kill -9`.
- MCP: the door tools stay 8 s without a session, counted from the bridge's last reconnect that found none. After the bin's restart that is at most about 15 s after the close (the bridge's last try lands at 7 s). A game that connects again later than that (its bridge retries about 1, 3, 7 and 15 s after the close, ±20 %, so its fourth try lands 12 to 18 s after it) empties the set and lists it again: two `list_changed`.
- MCP: every reconnect that finds no session starts the 8 s again. The bridge's own tries are bounded (at most four per close, and a new count only after a connection held 5 s). Two cases still keep the door tools of a game that is gone for as long as they go on: a bin that drops the bridge's socket again and again, each time 5 to 8 s after it opened, and tool calls that reconnect less than 8 s apart to a bin that drops each connection.
- MCP: screenshots and series need the game page visible (a hidden tab stops heartbeats). Frame sources reach `moku_wait` about once per second (D-15).
- MCP: `moku_device`, `moku_show` and `moku_select` need the tools page open: they change that page. A bin older than the bridge, or a page loaded before the bin was updated, answers "moku-editor or its editor page is older than the bridge; restart moku-editor and reload the page".
- MCP: `moku_hot_reload` waits for the bridge's own reconnect tries, which end 7 s after the close. A bin that needs longer to serve again is not back within the 15 s: the tool answers `isError`, and the next tool call connects. It reloads no game page: `moku_reload` follows it.
- MCP: `moku_project` reads the state as the hub last published it; `jsx:` keys are not in it. A bin that is still opening its index, or has none to publish, answers the "not published yet" text.
- MCP: `moku_series` is one forwarded `run`. A run of `editor.sheet` waits `frames × everyMs` on top of the call deadline (capped at +60 s) in bridge, hub and link, so 12 frames every 5000 ms fit. The `game.capture { sheet }` fallback keeps the plain deadline (`callTimeoutMs`, 5 s by default): a longer sheet there answers -32002 `timeout`.
- MCP: game pictures compress poorly. On merge-game in a 393 × 852 page a full shot is about 890 KB of base64, so the default screenshot comes back about 200 px wide. A 4-frame sheet is about 2 MB at full size; `editor.sheet` shrinks it to 1080 px wide in the page, and a sheet still above 300 KB is sent with the size note.
- MCP: a screenshot shown in Claude Code needs a browser with the game page open and visible. `claude mcp list` alone starts the bridge, which starts the bin, but no game session.
