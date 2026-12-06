import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path/posix";
import { createBrandConsole } from "@moku-labs/common/cli";
import type { KeysWatcher, PreparedPage } from "@moku-labs/game/cli";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CliDeps, PageModule } from "../../cli";
import { main, startBin, stopOnce } from "../../cli";
import type { E2eDeps } from "../../e2e";
import type { PreparePage, WatchKeys } from "../../engine-page";
import { runBridge } from "../../mcp/bridge";
import { perfDeps, perfLogText } from "../../perf/__tests__/helpers";
import { REEXEC_ENV } from "../../reexec";
import type { ReexecDeps } from "../../types";

// The bridge reads the real stdin: the cli test checks only the dispatch to it.
vi.mock("../../mcp/bridge", () => ({ runBridge: vi.fn(() => Promise.resolve(0)) }));

/** The default fake HTML bundle. */
const GAME_PAGE: PageModule = { default: new Response("<p>game</p>") };

let game: string;

beforeAll(async () => {
  game = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-")));
  await writeFile(join(game, "index.html"), "<html></html>");
  await writeFile(join(game, "data.json"), "{}");
});

afterAll(async () => {
  await rm(game, { recursive: true, force: true });
});

/**
 * Bin deps that record every console line and fake the HTML import.
 *
 * @param page - What the HTML import resolves with.
 * @returns The deps and the recorded lines.
 */
function createDeps(page: PageModule | Error = GAME_PAGE) {
  const lines: string[] = [];
  const ui = createBrandConsole({
    write: line => lines.push(line),
    writeError: line => lines.push(line),
    color: false
  });
  const deps: CliDeps = {
    ui,
    importPage: vi.fn(() => (page instanceof Error ? Promise.reject(page) : Promise.resolve(page))),
    exit: vi.fn()
  };
  return { deps, lines };
}

describe("startBin", () => {
  it("prints usage with 0 for --help", async () => {
    const { deps, lines } = createDeps();
    await expect(startBin(["--help"], deps)).resolves.toHaveProperty("code", 0);
    expect(lines.join("\n")).toContain("moku-editor <game-html>");
    expect(lines.join("\n")).toContain("--no-hmr");
    expect(lines.join("\n")).toContain("moku-editor mcp [<game-html>]");
    expect(lines.join("\n")).toContain("moku-editor mcp-config [<game-html>] [--port N]");
    expect(lines.join("\n")).toContain("moku-editor e2e -c <playwright config>");
    expect(lines.join("\n")).toContain(
      "moku-editor [--root DIR] [--preload FILE]… [--serve-plugin FILE]…"
    );
    expect(lines.join("\n")).toContain(
      "without an HTML file, a moku-game folder (index.ts + config.ts) gets its page from the engine"
    );
  });

  it("prints the error and usage with 2 for bad arguments", async () => {
    const { deps, lines } = createDeps();
    await expect(startBin(["x.html", "--host", "0.0.0.0"], deps)).resolves.toHaveProperty(
      "code",
      2
    );
    expect(lines.join("\n")).toContain("[moku-editor]");
  });

  it("answers 1 for a missing HTML file, a failed import and a non-bundle", async () => {
    const missing = createDeps();
    await expect(startBin([join(game, "nope.html")], missing.deps)).resolves.toHaveProperty(
      "code",
      1
    );
    const failing = createDeps(new Error("parse error"));
    await expect(startBin([join(game, "index.html")], failing.deps)).resolves.toHaveProperty(
      "code",
      1
    );
    expect(failing.lines.join("\n")).toContain("parse error");
    const empty = createDeps({});
    await expect(startBin([join(game, "index.html")], empty.deps)).resolves.toHaveProperty(
      "code",
      1
    );
  });

  it("answers 1 when the root cannot start the editor", async () => {
    const { deps, lines } = createDeps();
    const started = await startBin(
      [join(game, "index.html"), "--root", join(game, "missing")],
      deps
    );
    expect(started.code).toBe(1);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("serves the game, files and editor, prints URLs without the token, and stops", async () => {
    const { deps, lines } = createDeps();
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", game], deps);
    expect(started.code).toBe(0);
    const port = Number(/127\.0\.0\.1:(\d+)\//.exec(lines.join("\n"))?.[1]);
    const origin = `http://127.0.0.1:${port}`;
    try {
      const page = await fetch(`${origin}/`);
      expect(await page.text()).toBe("<p>game</p>");
      const data = await fetch(`${origin}/data.json`);
      expect(data.status).toBe(200);
      const hello = await fetch(`${origin}/__editor/hello`, { headers: { origin } });
      const body: { token: string } = await hello.json();
      expect(lines.join("\n")).not.toContain(body.token);
      expect(lines.join("\n")).toContain(`Tools  ${origin}/__editor/`);

      const second = createDeps();
      const busy = await startBin(
        [join(game, "index.html"), "--port", String(port), "--root", game],
        second.deps
      );
      expect(busy.code).toBe(1);
      expect(second.lines.join("\n")).toContain(`is in use · try --port ${port + 1}`);
    } finally {
      await started.stop?.();
    }
  });
});

describe("startBin log forwarding", () => {
  it("prints the files:project-on info line, so the server log shows the index is on", async () => {
    const { deps, lines } = createDeps();
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", game], deps);
    try {
      expect(started.code).toBe(0);
      await vi.waitFor(() => expect(lines.join("\n")).toContain("files:project-on {"), {
        timeout: 3000
      });
    } finally {
      await started.stop?.();
    }
  });
});

describe("startBin dev server (D-23)", () => {
  it("serves the game with Bun's HMR and console forwarding", async () => {
    const serve = vi.spyOn(Bun, "serve");
    const { deps } = createDeps();
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", game], deps);
    try {
      expect(started.code).toBe(0);
      expect(serve).toHaveBeenCalledTimes(1);
      const options: { development?: unknown } | undefined = serve.mock.calls[0]?.[0];
      expect(options?.development).toEqual({ hmr: true, console: true });
    } finally {
      serve.mockRestore();
      await started.stop?.();
    }
  });

  it("attaches its server: GET /__editor/hmr answers the bin's hot reload state", async () => {
    const { deps, lines } = createDeps();
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", game], deps);
    try {
      const port = Number(/127\.0\.0\.1:(\d+)\//.exec(lines.join("\n"))?.[1]);
      const response = await fetch(`http://127.0.0.1:${port}/__editor/hmr`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hmr: true, owner: "bin" });
    } finally {
      await started.stop?.();
    }
  });
});

describe("startBin hot reload switch (D-32)", () => {
  it("restarts the server on the same port with HMR flipped; the token stays; stop stops the new server", async () => {
    const serve = vi.spyOn(Bun, "serve");
    const { deps, lines } = createDeps();
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", game], deps);
    const port = Number(/127\.0\.0\.1:(\d+)\//.exec(lines.join("\n"))?.[1]);
    const origin = `http://127.0.0.1:${port}`;
    let token = "";
    try {
      const hello = await fetch(`${origin}/__editor/hello`, { headers: { origin } });
      token = ((await hello.json()) as { token: string }).token;

      const answer = await fetch(`${origin}/__editor/hmr`, {
        method: "POST",
        headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ hmr: false })
      });
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ hmr: false, owner: "bin" });

      await vi.waitFor(() => expect(serve).toHaveBeenCalledTimes(2), { timeout: 5000 });
      const options: { port?: unknown; development?: unknown } | undefined =
        serve.mock.calls[1]?.[0];
      expect(options?.port).toBe(port);
      expect(options?.development).toEqual({ hmr: false, console: true });

      const again = await fetch(`${origin}/__editor/hello`, { headers: { origin } });
      expect(((await again.json()) as { token: string }).token).toBe(token);
      await expect(fetch(`${origin}/__editor/hmr`).then(r => r.json())).resolves.toEqual({
        hmr: false,
        owner: "bin"
      });
    } finally {
      serve.mockRestore();
      await started.stop?.();
    }
    await expect(fetch(`${origin}/`)).rejects.toThrow();
  });

  it("waits for Bun's bundler before it serves with HMR; a failed wait is one warning and the server still restarts (D-57)", async () => {
    const serve = vi.spyOn(Bun, "serve");
    const build = vi.spyOn(Bun, "build").mockRejectedValue(new Error("no bundler"));
    const { deps, lines } = createDeps();
    const argv = [join(game, "index.html"), "--port", "0", "--root", game, "--no-hmr"];
    const started = await startBin(argv, deps);
    const port = Number(/127\.0\.0\.1:(\d+)\//.exec(lines.join("\n"))?.[1]);
    const origin = `http://127.0.0.1:${port}`;
    try {
      const hello = await fetch(`${origin}/__editor/hello`, { headers: { origin } });
      const { token } = (await hello.json()) as { token: string };

      const answer = await fetch(`${origin}/__editor/hmr`, {
        method: "POST",
        headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ hmr: true })
      });
      expect(answer.status).toBe(200);

      await vi.waitFor(() => expect(serve).toHaveBeenCalledTimes(2), { timeout: 5000 });
      const options: { development?: unknown } | undefined = serve.mock.calls[1]?.[0];
      expect(options?.development).toEqual({ hmr: true, console: true });
      expect(build).toHaveBeenCalledTimes(1);
      expect(build.mock.invocationCallOrder[0]).toBeLessThan(
        serve.mock.invocationCallOrder[1] ?? 0
      );
      const warnings = lines.filter(line => line.includes("Bun's bundler"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("no bundler");
    } finally {
      build.mockRestore();
      serve.mockRestore();
      await started.stop?.();
    }
  });
});

describe("startBin --no-hmr (R6)", () => {
  it("serves with Bun HMR off and console forwarding kept", async () => {
    const serve = vi.spyOn(Bun, "serve");
    const { deps } = createDeps();
    const argv = [join(game, "index.html"), "--port", "0", "--root", game, "--no-hmr"];
    const started = await startBin(argv, deps);
    try {
      expect(started.code).toBe(0);
      const options: { development?: unknown } | undefined = serve.mock.calls[0]?.[0];
      expect(options?.development).toEqual({ hmr: false, console: true });
    } finally {
      serve.mockRestore();
      await started.stop?.();
    }
  });

  it("still attaches its server: GET /__editor/hmr answers hmr false, owner bin", async () => {
    const { deps, lines } = createDeps();
    const argv = [join(game, "index.html"), "--no-hmr", "--port", "0", "--root", game];
    const started = await startBin(argv, deps);
    try {
      const port = Number(/127\.0\.0\.1:(\d+)\//.exec(lines.join("\n"))?.[1]);
      const response = await fetch(`http://127.0.0.1:${port}/__editor/hmr`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hmr: false, owner: "bin" });
    } finally {
      await started.stop?.();
    }
  });
});

describe("startBin --packed (F128)", () => {
  let packed: string;

  beforeAll(async () => {
    packed = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-packed-")));
    await mkdir(join(packed, "dist", "assets", "board"), { recursive: true });
    await mkdir(join(packed, "generated"), { recursive: true });
    await writeFile(join(packed, "index.html"), "<html></html>");
    await writeFile(join(packed, "loose.png"), "loose");
    await writeFile(join(packed, "generated", "manifest.json"), '{"from":"generated"}');
    await writeFile(join(packed, "dist", "assets", "manifest.json"), '{"from":"pack"}');
    await writeFile(join(packed, "dist", "assets", "board", "page-0.webp"), "page");
  });

  afterAll(async () => {
    await rm(packed, { recursive: true, force: true });
  });

  /**
   * Serves a folder on a free port, runs the check and stops the bin.
   *
   * @param flags - The flags after the html file.
   * @param check - What to do with the game's URL and the printed lines.
   */
  async function serving(
    flags: readonly string[],
    check: (url: string, lines: readonly string[]) => Promise<void>
  ): Promise<void> {
    const { deps, lines } = createDeps();
    const html = join(packed, "index.html");
    const argv = [html, "--port", "0", "--root", packed, "--no-hmr", ...flags];
    const { stop } = await startBin(argv, deps);
    try {
      const url = /Game\s+(http:\/\/\S+)/.exec(lines.join("\n"))?.[1];
      await check(url ?? "", lines);
    } finally {
      await stop?.();
    }
  }

  it("answers /manifest.json and the files from dist/assets, not from the game folder", async () => {
    await serving(["--packed"], async url => {
      const manifest = await fetch(`${url}manifest.json`);
      const page = await fetch(`${url}board/page-0.webp`);
      const loose = await fetch(`${url}loose.png`);
      await expect(manifest.json()).resolves.toEqual({ from: "pack" });
      expect(page.status).toBe(200);
      expect(loose.status).toBe(404);
    });
  });

  it("serves the game folder without the flag", async () => {
    await serving([], async url => {
      const manifest = await fetch(`${url}manifest.json`);
      await expect(manifest.json()).resolves.toEqual({ from: "generated" });
    });
  });

  it("says that new art needs a pack", async () => {
    await serving(["--packed"], (_url, lines) => {
      expect(lines.join("\n")).toContain("moku-game pack");
      return Promise.resolve();
    });
  });

  it("refuses a game with no pack: answers 1, names the command, starts nothing", async () => {
    const { deps, lines } = createDeps();
    const argv = [join(game, "index.html"), "--port", "0", "--root", game, "--packed"];
    await expect(startBin(argv, deps)).resolves.toEqual({ code: 1 });
    expect(lines.join("\n")).toContain(`no packed build in "${join(game, "dist", "assets")}"`);
    expect(lines.join("\n")).toContain('Run "moku-game pack" first.');
    expect(deps.importPage).not.toHaveBeenCalled();
  });
});

describe("main", () => {
  it("resolves with the code and stops on SIGINT while serving", async () => {
    expect(await main(["--help"], createDeps().deps)).toBe(0);
    const { deps, lines } = createDeps();
    expect(await main([join(game, "index.html"), "--port", "0", "--root", game], deps)).toBe(0);
    process.emit("SIGINT");
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));
    expect(lines.join("\n")).toContain("stopped");
    process.emit("SIGTERM");
  });

  it("a SIGTERM that lands while the bin starts stops it once it serves, with exit 0", async () => {
    const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const { deps, lines } = createDeps();
    const importPage = deps.importPage;
    const started = main([join(game, "index.html"), "--port", "0", "--root", game], {
      ...deps,
      importPage: async url => {
        // The signal comes mid-start, before the bin's own handlers exist.
        process.emit("SIGTERM");
        return importPage(url);
      }
    });
    expect(await started).toBe(0);
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));
    expect(lines.join("\n")).toContain("stopped");
    expect(deps.exit).toHaveBeenCalledTimes(1);
    // The early handlers are gone; the once-handlers of the stopped bin are no-ops, emitting removes them.
    process.emit("SIGINT");
    process.emit("SIGTERM");
    expect(deps.exit).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("SIGINT")).toBe(before.int);
    expect(process.listenerCount("SIGTERM")).toBe(before.term);
  });

  it("a start that throws releases the early signal handlers", async () => {
    const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const { deps } = createDeps();
    // The re-exec check reads the cwd first, before anything serves: a throw there leaves nothing running.
    const { reexec } = reexecDeps(0);
    const failing: CliDeps = {
      ...deps,
      reexec: {
        ...reexec,
        cwd: () => {
          throw new Error("boom");
        }
      }
    };
    await expect(
      main([join(game, "index.html"), "--port", "0", "--root", game], failing)
    ).rejects.toThrow("boom");
    expect(process.listenerCount("SIGINT")).toBe(before.int);
    expect(process.listenerCount("SIGTERM")).toBe(before.term);
  });

  it("a command that does not serve leaves the signals alone", async () => {
    const before = process.listenerCount("SIGTERM");
    expect(await main(["--help"], createDeps().deps)).toBe(0);
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });
});

describe("main in a re-spawned bin (A4)", () => {
  it("stops gracefully and exits 0 once its parent is gone, also after a SIGKILL of the parent", async () => {
    const { deps, lines } = createDeps();
    const { reexec, interval, orphan, tick } = reexecDeps(0, { [REEXEC_ENV]: "1" });
    const argv = [join(game, "index.html"), "--port", "0", "--root", game];
    expect(await main(argv, { ...deps, reexec })).toBe(0);
    const discovery = join(game, ".moku", "editor.json");
    expect(existsSync(discovery)).toBe(true);
    expect(interval).toHaveBeenCalledWith(1000, expect.any(Function));

    tick();
    expect(deps.exit).not.toHaveBeenCalled();
    orphan();
    tick();
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));
    expect(lines.join("\n")).toContain("stopped");
    expect(existsSync(discovery)).toBe(false);

    // The once-handlers of the stopped bin are no-ops now; emitting removes them.
    process.emit("SIGINT");
    process.emit("SIGTERM");
    expect(deps.exit).toHaveBeenCalledTimes(1);
  });

  it("reads its parent pid before the start: a parent that died while the bin started stops it on the first check", async () => {
    const { deps, lines } = createDeps();
    const { reexec, orphan, tick } = reexecDeps(0, { [REEXEC_ENV]: "1" });
    const importPage = deps.importPage;
    const argv = [join(game, "index.html"), "--port", "0", "--root", game];
    const code = await main(argv, {
      ...deps,
      reexec,
      importPage: async url => {
        // The parent dies mid-start, before the bin serves: the system adopts the child.
        orphan();
        return importPage(url);
      }
    });
    expect(code).toBe(0);
    expect(deps.exit).not.toHaveBeenCalled();

    tick();
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));
    expect(lines.join("\n")).toContain("stopped");
    expect(existsSync(join(game, ".moku", "editor.json"))).toBe(false);

    // The once-handlers of the stopped bin are no-ops now; emitting removes them.
    process.emit("SIGINT");
    process.emit("SIGTERM");
    expect(deps.exit).toHaveBeenCalledTimes(1);
  });

  it("a bin started by hand watches no parent", async () => {
    const { deps } = createDeps();
    const { reexec, interval } = reexecDeps(0);
    const argv = [join(game, "index.html"), "--port", "0", "--root", game];
    expect(await main(argv, { ...deps, reexec })).toBe(0);
    expect(interval).not.toHaveBeenCalled();
    process.emit("SIGINT");
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));
    process.emit("SIGTERM");
  });
});

describe("stopOnce", () => {
  it("stops once, prints stopped and exits 0", async () => {
    const { deps, lines } = createDeps();
    const stop = vi.fn(() => Promise.resolve());
    const onSignal = stopOnce(stop, deps);
    await onSignal();
    await onSignal();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledWith(0);
    expect(lines.join("\n")).toContain("stopped");
  });

  it("prints a stop failure and still exits 0", async () => {
    const { deps, lines } = createDeps();
    await stopOnce(() => Promise.reject(new Error("boom")), deps)();
    expect(lines.join("\n")).toContain("boom");
    expect(deps.exit).toHaveBeenCalledWith(0);
  });
});

describe("startBin mcp-config (M8)", () => {
  it("prints the .mcp.json snippet and the claude mcp add line verbatim, exit 0", async () => {
    const { deps, lines } = createDeps();
    const started = await startBin(["mcp-config", "web/index.html", "--port", "3000"], deps);
    expect(started).toEqual({ code: 0 });
    expect(lines[0]).toBe("{");
    expect(lines.join("\n")).toContain('"mcpServers"');
    expect(lines.at(-1)).toBe(
      "claude mcp add moku-editor -- bunx moku-editor mcp web/index.html --port 3000"
    );
    expect(deps.importPage).not.toHaveBeenCalled();
  });

  it("resolves main with 0 and registers no signal handler", async () => {
    const before = process.listenerCount("SIGINT");
    expect(await main(["mcp-config"], createDeps().deps)).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("startBin mcp (U4)", () => {
  it("runs the stdio bridge with the mcp arguments, prints nothing and answers its code", async () => {
    const { deps, lines } = createDeps();
    const argv = ["mcp", "web/index.html", "--port", "3000", "--no-hmr"];
    await expect(startBin(argv, deps)).resolves.toEqual({ code: 0 });
    expect(runBridge).toHaveBeenCalledWith({
      kind: "mcp",
      html: "web/index.html",
      port: 3000,
      root: ".",
      hmr: false
    });
    expect(lines).toEqual([]);
    expect(deps.importPage).not.toHaveBeenCalled();
  });
});

/**
 * Stub e2e deps: one project with one spec file in the list, every run answers `code`.
 *
 * @param code - The exit code of each run.
 * @returns The deps.
 */
function e2eStub(code: number) {
  return {
    env: {},
    run: vi.fn<E2eDeps["run"]>(() => Promise.resolve(code)),
    capture: vi.fn<E2eDeps["capture"]>(() =>
      Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          config: { rootDir: "/game/e2e", projects: [{ name: "desktop" }] },
          suites: [{ specs: [{ file: "a.spec.ts", tests: [{ projectName: "desktop" }] }] }]
        })
      })
    )
  };
}

describe("startBin e2e (D-52, D-53)", () => {
  it("dispatches to the e2e runner and answers its code", async () => {
    const { deps } = createDeps();
    const e2e = e2eStub(3);
    await expect(startBin(["e2e", "-c", "x.ts"], { ...deps, e2e })).resolves.toEqual({ code: 3 });
    expect(e2e.run).toHaveBeenCalledWith(
      [
        "playwright",
        "test",
        "-c",
        "x.ts",
        "--project=desktop",
        String.raw`^/game/e2e/a\.spec\.ts$`,
        "--pass-with-no-tests"
      ],
      { PORT: "4417" }
    );
    expect(deps.importPage).not.toHaveBeenCalled();
  });

  it("prints the missing config with the usage, exit 2", async () => {
    const { deps, lines } = createDeps();
    const e2e = e2eStub(0);
    await expect(startBin(["e2e", "-g", "x"], { ...deps, e2e })).resolves.toEqual({ code: 2 });
    expect(lines.join("\n")).toContain("[moku-editor] e2e needs the Playwright config: -c <file>");
    expect(e2e.run).not.toHaveBeenCalled();
  });

  it("resolves main with the code and leaves the signals alone", async () => {
    const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const { deps } = createDeps();
    expect(await main(["e2e", "-c", "x.ts"], { ...deps, e2e: e2eStub(0) })).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(before.int);
    expect(process.listenerCount("SIGTERM")).toBe(before.term);
  });
});

describe("startBin discovery file (M3, M6)", () => {
  it("writes .moku/editor.json 0600 after serving, never prints the token, removes it on stop", async () => {
    const { deps, lines } = createDeps();
    const exits = process.listenerCount("exit");
    const html = join(game, "index.html");
    const started = await startBin([html, "--port", "0", "--root", game], deps);
    const path = join(game, ".moku", "editor.json");
    try {
      const port = Number(/127\.0\.0\.1:(\d+)\//.exec(lines.join("\n"))?.[1]);
      const origin = `http://127.0.0.1:${port}`;
      const hello = await fetch(`${origin}/__editor/hello`, { headers: { origin } });
      const body: { ws: string; token: string } = await hello.json();
      const file = JSON.parse(readFileSync(path, "utf8"));
      expect(file).toEqual({
        version: 1,
        pid: process.pid,
        port,
        url: origin,
        ws: `ws://127.0.0.1:${port}/__editor/ws`,
        token: body.token,
        root: game,
        html,
        startedAt: expect.any(Number)
      });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(lines.join("\n")).not.toContain(body.token);
      expect(process.listenerCount("exit")).toBe(exits + 1);
    } finally {
      await started.stop?.();
    }
    expect(existsSync(path)).toBe(false);
    expect(process.listenerCount("exit")).toBe(exits);
  });

  it("warns and keeps serving when the file cannot be written", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-blocked-")));
    await writeFile(join(root, ".moku"), "a file where the folder should be");
    const { deps, lines } = createDeps();
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", root], deps);
    try {
      expect(started.code).toBe(0);
      expect(lines.join("\n")).toContain("[moku-editor] could not write .moku/editor.json");
      expect(lines.join("\n")).toContain("Tools  http://127.0.0.1:");
    } finally {
      await started.stop?.();
      await rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * The removal of a signal handler the fake reexec never added.
 */
function keepHandlers(): void {
  // Nothing was added, so nothing is removed.
}

/**
 * Reexec deps with a fake spawn whose child exits at once with a code, and a parent watch the
 * test drives: `orphan()` makes the parent pid change, `tick()` runs the periodic check.
 *
 * @param code - The child's exit code.
 * @param env - The process environment.
 * @returns The deps, the spawn mock and the parent watch controls.
 */
function reexecDeps(code: number, env: ReexecDeps["env"] = {}) {
  const spawn = vi.fn<ReexecDeps["spawn"]>(() => ({
    exited: Promise.resolve(code),
    kill: vi.fn()
  }));
  let parent = 4000;
  const ticks: (() => void)[] = [];
  const interval = vi.fn<ReexecDeps["interval"]>((_ms, tick) => {
    ticks.push(tick);
    return vi.fn();
  });
  const reexec: ReexecDeps = {
    cwd: () => tmpdir(),
    env,
    command: ["bun", "bin.ts"],
    spawn,
    onSignal: () => keepHandlers,
    ppid: () => parent,
    interval,
    parentCheckMs: 1000
  };
  const orphan = (): void => {
    parent = 1;
  };
  const tick = (): void => {
    for (const check of ticks) check();
  };
  return { reexec, spawn, interval, orphan, tick };
}

describe("startBin re-spawn in the game root (B2)", () => {
  it("answers the child's code and serves nothing itself when the root has [serve.static]", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-bunfig-")));
    await writeFile(join(root, "index.html"), "<html></html>");
    await writeFile(join(root, "bunfig.toml"), '[serve.static]\nplugins = ["./p.ts"]\n');
    const { deps } = createDeps();
    const { reexec, spawn } = reexecDeps(7);
    try {
      const started = await startBin([join(root, "index.html"), "--root", root], {
        ...deps,
        reexec
      });
      expect(started).toEqual({ code: 7 });
      expect(spawn).toHaveBeenCalledWith(expect.arrayContaining(["--root", root]), {
        cwd: root,
        env: { [REEXEC_ENV]: "1" }
      });
      expect(deps.importPage).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serves itself when the root has no [serve.static] bunfig", async () => {
    const { deps } = createDeps();
    const { reexec, spawn } = reexecDeps(7);
    const started = await startBin([join(game, "index.html"), "--port", "0", "--root", game], {
      ...deps,
      reexec
    });
    try {
      expect(started.code).toBe(0);
      expect(spawn).not.toHaveBeenCalled();
      expect(deps.importPage).toHaveBeenCalledTimes(1);
    } finally {
      await started.stop?.();
    }
  });
});

/**
 * A preparePage that refuses the game's config, as the engine does.
 *
 * @returns Never: rejects with the engine's `[game]` error.
 */
function refusePage(): Promise<never> {
  return Promise.reject(new Error("[game] config.ts: page.title is refused."));
}

/**
 * How many SIGINT and SIGTERM handlers this process has. With none of the bin's own, a signal
 * takes the default action and ends the process.
 *
 * @returns The two counts.
 */
function handlerCounts() {
  return { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
}

describe("startBin engine page (B5)", () => {
  let base: string;
  let moku: string;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-engine-")));
    moku = join(base, "games", "timber");
    await mkdir(moku, { recursive: true });
    await writeFile(join(moku, "index.ts"), "export default {};");
    await writeFile(join(moku, "config.ts"), "export default {};");
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** The page the stubbed engine writes. */
  const page = () => ({
    html: join(moku, ".moku", "index.html"),
    bunfig: join(moku, ".moku", "bunfig.toml"),
    engine: { id: "0.0.0+src", version: "0.0.0", dist: "src", folder: "/fixture" }
  });

  /**
   * Bin deps for the engine page: the reexec deps with the cwd `base`, and an importCli whose
   * preparePage answers the page (or the given stub) and whose watchKeys answers a watcher with a
   * recorded `close`.
   *
   * @param prepare - The preparePage stub.
   * @param code - The exit code of the re-spawned bin.
   * @returns The deps, the lines, and the spawn, preparePage, watchKeys and close mocks.
   */
  function engineDeps(prepare: PreparePage = () => Promise.resolve(page()), code = 0) {
    const { deps, lines } = createDeps();
    const { reexec, spawn } = reexecDeps(code);
    const preparePage = vi.fn<PreparePage>(prepare);
    const close = vi.fn<KeysWatcher["close"]>();
    const watchKeys = vi.fn<WatchKeys>(() => Promise.resolve({ close }));
    const importCli = vi.fn(() => Promise.resolve({ preparePage, watchKeys }));
    return {
      deps: { ...deps, reexec: { ...reexec, cwd: () => base }, importCli },
      lines,
      spawn,
      preparePage,
      watchKeys,
      close,
      importCli
    };
  }

  it("answers 1 without the real process (no reexec dep): the page needs a re-run", async () => {
    const { deps, lines } = createDeps();
    await expect(startBin(["--root", moku], deps)).resolves.toEqual({ code: 1 });
    expect(lines.join("\n")).toContain(
      "[moku-editor] the engine page needs the real process: pass the game HTML file"
    );
  });

  it("answers 2 for a root that is not a moku-game folder", async () => {
    const { deps, lines, importCli } = engineDeps();
    await expect(startBin(["--root", "games"], deps)).resolves.toEqual({ code: 2 });
    expect(lines.join("\n")).toContain(
      `[moku-editor] ${join(base, "games")} has no index.ts and config.ts: pass the game HTML file, or run in a moku-game folder`
    );
    expect(importCli).not.toHaveBeenCalled();
  });

  it("answers 1 with the install hint when @moku-labs/game/cli does not resolve", async () => {
    const { deps, lines } = engineDeps();
    const failing = { ...deps, importCli: () => Promise.reject(new Error("Cannot find module")) };
    await expect(startBin(["--root", moku], failing)).resolves.toEqual({ code: 1 });
    expect(lines.join("\n")).toContain(
      `[moku-editor] @moku-labs/game/cli does not resolve from ${moku}: install @moku-labs/game >=0.13.1 in the game`
    );
  });

  it("imports the engine's cli from the root by default: none resolves here, so the install hint", async () => {
    // An empty node_modules above the game keeps Bun from resolving through its global cache.
    await mkdir(join(base, "node_modules"), { recursive: true });
    const { deps, lines, spawn } = engineDeps();
    const withDefault: CliDeps = {
      ui: deps.ui,
      importPage: deps.importPage,
      exit: deps.exit,
      reexec: deps.reexec
    };
    await expect(startBin(["--root", moku], withDefault)).resolves.toEqual({ code: 1 });
    expect(lines.join("\n")).toContain(`@moku-labs/game/cli does not resolve from ${moku}`);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("answers 1 with the engine's [game] text when preparePage throws, and re-runs nothing", async () => {
    const { deps, lines, spawn, watchKeys } = engineDeps(refusePage);
    await expect(startBin(["--root", moku], deps)).resolves.toEqual({ code: 1 });
    expect(lines.join("\n")).toContain("[game] config.ts: page.title is refused.");
    expect(spawn).not.toHaveBeenCalled();
    expect(watchKeys).not.toHaveBeenCalled();
  });

  it("prepares the page from the root, re-runs the bin under its bunfig and answers the child's code", async () => {
    const { deps, spawn, preparePage, importCli } = engineDeps(undefined, 7);
    const argv = ["--root", "games/timber", "--port", "0", "--no-hmr", "--preload", "p.ts"];
    const withPlugin = [...argv, "--serve-plugin", "plugins/marker.ts"];
    await expect(startBin(withPlugin, deps)).resolves.toEqual({ code: 7 });

    expect(importCli).toHaveBeenCalledWith(moku);
    const [root, options] = preparePage.mock.calls[0] ?? [];
    expect(root).toBe(moku);
    expect(options?.agents).toEqual(["@moku-labs/editor/agent/page"]);
    expect(options?.preload).toEqual([join(base, "p.ts")]);
    expect(options?.servePlugins?.[0]).toBe(join(base, "plugins", "marker.ts"));

    expect(spawn).toHaveBeenCalledWith(
      [
        "bun",
        `--config=${page().bunfig}`,
        "bin.ts",
        page().html,
        "--root",
        moku,
        "--port",
        "0",
        "--no-hmr"
      ],
      { cwd: moku, env: { [REEXEC_ENV]: "1" } }
    );
    expect(deps.importPage).not.toHaveBeenCalled();
  });

  it("writes the page again, with the same options, when a .dev.ts appears while the game runs (F307 b)", async () => {
    const { deps, spawn, preparePage } = engineDeps();
    const exited = Promise.withResolvers<number>();
    spawn.mockImplementation(() => ({ exited: exited.promise, kill: vi.fn() }));
    let onChange: ((file: string | undefined) => void) | undefined;
    const close = vi.fn();
    const watchFolder = vi.fn<NonNullable<CliDeps["watchFolder"]>>((_folder, listener) => {
      onChange = listener;
      return { close };
    });

    const started = startBin(["--root", moku, "--preload", "p.ts"], { ...deps, watchFolder });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(watchFolder).toHaveBeenCalledWith(moku, expect.any(Function));

    onChange?.("features/pass/pass.dev.ts");
    await vi.waitFor(() => expect(preparePage).toHaveBeenCalledTimes(2));
    expect(preparePage.mock.calls[1]).toEqual(preparePage.mock.calls[0]);

    exited.resolve(0);
    await expect(started).resolves.toEqual({ code: 0 });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("warns with the engine's line when the rewrite is refused, and the game keeps running (F307 b)", async () => {
    const { deps, lines, spawn, preparePage } = engineDeps();
    const exited = Promise.withResolvers<number>();
    spawn.mockImplementation(() => ({ exited: exited.promise, kill: vi.fn() }));
    let onChange: ((file: string | undefined) => void) | undefined;
    const watchFolder = vi.fn<NonNullable<CliDeps["watchFolder"]>>((_folder, listener) => {
      onChange = listener;
      return { close: vi.fn() };
    });

    const started = startBin(["--root", moku], { ...deps, watchFolder });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    preparePage.mockImplementationOnce(refusePage);
    onChange?.("features/pass/pass.dev.ts");
    await vi.waitFor(() =>
      expect(lines.join("\n")).toContain("[game] config.ts: page.title is refused.")
    );

    exited.resolve(0);
    await expect(started).resolves.toEqual({ code: 0 });
  });

  describe("--packed (F128)", () => {
    it("starts no keys watch and re-runs the child with the flag", async () => {
      await mkdir(join(moku, "dist", "assets"), { recursive: true });
      await writeFile(join(moku, "dist", "assets", "manifest.json"), "{}");
      try {
        const { deps, spawn, watchKeys, close } = engineDeps();
        await expect(startBin(["--root", moku, "--packed"], deps)).resolves.toEqual({ code: 0 });
        expect(watchKeys).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        expect(spawn.mock.calls[0]?.[0]).toContain("--packed");
      } finally {
        await rm(join(moku, "dist"), { recursive: true, force: true });
      }
    });

    it("re-runs the child with the --device phone, the flag or ANDROID_SERIAL (bug E13: the child lost the chosen phone)", async () => {
      const flag = engineDeps();
      await expect(startBin(["--root", moku, "--device", "R5CX1234"], flag.deps)).resolves.toEqual({
        code: 0
      });
      expect(flag.spawn.mock.calls[0]?.[0].slice(-2)).toEqual(["--device", "R5CX1234"]);

      const env = engineDeps();
      const withEnv = { ...env.deps, env: { ANDROID_SERIAL: "emulator-5554" } };
      await expect(startBin(["--root", moku], withEnv)).resolves.toEqual({ code: 0 });
      expect(env.spawn.mock.calls[0]?.[0].slice(-2)).toEqual(["--device", "emulator-5554"]);

      const none = engineDeps();
      await expect(startBin(["--root", moku], none.deps)).resolves.toEqual({ code: 0 });
      expect(none.spawn.mock.calls[0]?.[0]).not.toContain("--device");
    });

    it("refuses a game with no pack before the page is written", async () => {
      const { deps, lines, spawn, importCli } = engineDeps();
      await expect(startBin(["--root", moku, "--packed"], deps)).resolves.toEqual({ code: 1 });
      expect(lines.join("\n")).toContain('Run "moku-game pack" first.');
      expect(importCli).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("refuses a dist/assets with no manifest: that is not a pack", async () => {
      await mkdir(join(moku, "dist", "assets"), { recursive: true });
      try {
        const { deps, spawn } = engineDeps();
        await expect(startBin(["--root", moku, "--packed"], deps)).resolves.toEqual({ code: 1 });
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        await rm(join(moku, "dist"), { recursive: true, force: true });
      }
    });
  });

  describe("keys watch (D-54, D-55)", () => {
    /** The message of a failed scan, as the engine hands it to `onError`. */
    const BROKEN = "[game] i18n: features/home/strings/en.json could not be read.";

    /** The engine's refusal of a game config, as `watchKeys` rejects with it. */
    const REFUSED = "[game] config.ts: page.title is refused.";

    it("starts the engine's watch for the root after preparePage, and spawns only after its first scan", async () => {
      const { deps, spawn, preparePage, watchKeys, close, importCli } = engineDeps();
      const scan = Promise.withResolvers<KeysWatcher>();
      watchKeys.mockImplementation(() => scan.promise);
      const started = startBin(["--root", "games/timber"], deps);

      await vi.waitFor(() => expect(watchKeys).toHaveBeenCalledTimes(1));
      expect(watchKeys).toHaveBeenCalledWith(moku, { onError: expect.any(Function) });
      expect(preparePage).toHaveBeenCalledTimes(1);
      // The first scan still runs: generated/ is not fresh yet, so no child serves.
      await new Promise(resolve => setImmediate(resolve));
      expect(spawn).not.toHaveBeenCalled();

      scan.resolve({ close });
      await expect(started).resolves.toEqual({ code: 0 });
      expect(spawn).toHaveBeenCalledTimes(1);
      // The same import gives both functions: the engine is imported once.
      expect(importCli).toHaveBeenCalledTimes(1);
      const prepared = preparePage.mock.invocationCallOrder[0] ?? Number.NaN;
      const watched = watchKeys.mock.invocationCallOrder[0] ?? Number.NaN;
      const spawned = spawn.mock.invocationCallOrder[0] ?? Number.NaN;
      expect(prepared).toBeLessThan(watched);
      expect(watched).toBeLessThan(spawned);
    });

    it("keeps the watch open while the child runs and closes it once when the child exits with 0", async () => {
      const { deps, spawn, close } = engineDeps();
      const child = Promise.withResolvers<number>();
      spawn.mockImplementation(() => ({ exited: child.promise, kill: vi.fn() }));
      const started = startBin(["--root", moku], deps);

      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      expect(close).not.toHaveBeenCalled();

      child.resolve(0);
      await expect(started).resolves.toEqual({ code: 0 });
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("closes the watch once when the child exits with a non-zero code, and answers that code", async () => {
      const { deps, close } = engineDeps(undefined, 7);
      await expect(startBin(["--root", moku], deps)).resolves.toEqual({ code: 7 });
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("closes the watch once when the spawn throws", async () => {
      const { deps, spawn, close } = engineDeps();
      spawn.mockImplementation(() => {
        throw new Error("spawn failed");
      });
      await expect(startBin(["--root", moku], deps)).rejects.toThrow("spawn failed");
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("prints one warning per failed scan, on the first scan and during the run, and the child still runs", async () => {
      const { deps, lines, spawn, watchKeys, close } = engineDeps();
      const warn = vi.spyOn(deps.ui, "warn");
      const error = vi.spyOn(deps.ui, "error");
      const child = Promise.withResolvers<number>();
      spawn.mockImplementation(() => ({ exited: child.promise, kill: vi.fn() }));
      watchKeys.mockImplementation((_root, watch) => {
        // A failed first scan does not reject: the engine reports it and the watch goes on.
        watch?.onError?.(BROKEN);
        return Promise.resolve({ close });
      });
      const started = startBin(["--root", moku], deps);

      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      expect(warn.mock.calls).toEqual([[BROKEN]]);

      // A broken strings JSON saved while the child serves: one more warning, nothing stops.
      watchKeys.mock.calls[0]?.[1]?.onError?.(BROKEN);
      expect(warn.mock.calls).toEqual([[BROKEN], [BROKEN]]);
      expect(close).not.toHaveBeenCalled();

      child.resolve(0);
      await expect(started).resolves.toEqual({ code: 0 });
      expect(error).not.toHaveBeenCalled();
      expect(lines.filter(line => line.includes(BROKEN))).toHaveLength(2);
    });

    it("prints the engine's message, answers 1 and spawns nothing when watchKeys rejects", async () => {
      const { deps, lines, spawn, watchKeys, close } = engineDeps();
      const error = vi.spyOn(deps.ui, "error");
      watchKeys.mockImplementation(() => Promise.reject(new Error(REFUSED)));

      await expect(startBin(["--root", moku], deps)).resolves.toEqual({ code: 1 });
      expect(error.mock.calls).toEqual([[REFUSED]]);
      expect(lines.join("\n")).toContain(REFUSED);
      expect(spawn).not.toHaveBeenCalled();
      // A rejected watchKeys leaves no watcher: there is nothing to close.
      expect(close).not.toHaveBeenCalled();
    });

    it("prints one warning when close throws and still answers the child's code", async () => {
      const { deps, close } = engineDeps(undefined, 7);
      const warn = vi.spyOn(deps.ui, "warn");
      close.mockImplementation(() => {
        throw new Error("close failed");
      });

      await expect(startBin(["--root", moku], deps)).resolves.toEqual({ code: 7 });
      expect(close).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls).toEqual([["close failed"]]);
    });

    it("the html form never imports the engine's cli and starts no watch, served here or re-spawned", async () => {
      const { deps, spawn, watchKeys, importCli } = engineDeps();

      // Served by this process: the root has no [serve.static] bunfig.
      const html = join(game, "index.html");
      const started = await startBin([html, "--port", "0", "--root", game], deps);
      try {
        expect(started.code).toBe(0);
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        await started.stop?.();
      }

      // Re-spawned in a root whose bunfig has [serve.static].
      const root = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-html-")));
      await writeFile(join(root, "index.html"), "<html></html>");
      await writeFile(join(root, "bunfig.toml"), '[serve.static]\nplugins = ["./p.ts"]\n');
      try {
        const respawned = await startBin([join(root, "index.html"), "--root", root], deps);
        expect(respawned).toEqual({ code: 0 });
        expect(spawn).toHaveBeenCalledTimes(1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }

      expect(importCli).not.toHaveBeenCalled();
      expect(watchKeys).not.toHaveBeenCalled();
    });
  });

  describe("signals before the spawn", () => {
    it("main catches no SIGINT or SIGTERM while the page is written and the first scan runs, so the signal ends the bin before any child", async () => {
      const before = handlerCounts();
      const writing = Promise.withResolvers<PreparedPage>();
      const { deps, spawn, preparePage, watchKeys, close } = engineDeps(() => writing.promise);
      const scan = Promise.withResolvers<KeysWatcher>();
      watchKeys.mockImplementation(() => scan.promise);
      const atSpawn: ReturnType<typeof handlerCounts>[] = [];
      spawn.mockImplementation(() => {
        atSpawn.push(handlerCounts());
        return { exited: Promise.resolve(7), kill: vi.fn() };
      });

      const running = main(["--root", moku], deps);

      // The engine writes the page: no handler of the bin would swallow a Ctrl+C.
      await vi.waitFor(() => expect(preparePage).toHaveBeenCalledTimes(1));
      expect(handlerCounts()).toEqual(before);

      // The first keys scan runs, which can be long: still none, and no child yet.
      writing.resolve(page());
      await vi.waitFor(() => expect(watchKeys).toHaveBeenCalledTimes(1));
      expect(handlerCounts()).toEqual(before);
      expect(spawn).not.toHaveBeenCalled();

      // From the spawn on the forwarders of the re-run own the signals (deps.reexec.onSignal).
      scan.resolve({ close });
      await expect(running).resolves.toBe(7);
      expect(atSpawn).toEqual([before]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(handlerCounts()).toEqual(before);
      expect(deps.exit).not.toHaveBeenCalled();
    });

    it("the html form keeps its early handlers, also when it is re-spawned: they are on at the spawn and off after the child", async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-early-")));
      await writeFile(join(root, "index.html"), "<html></html>");
      await writeFile(join(root, "bunfig.toml"), '[serve.static]\nplugins = ["./p.ts"]\n');
      const before = handlerCounts();
      const { deps, spawn } = engineDeps();
      const atSpawn: ReturnType<typeof handlerCounts>[] = [];
      spawn.mockImplementation(() => {
        atSpawn.push(handlerCounts());
        return { exited: Promise.resolve(0), kill: vi.fn() };
      });
      try {
        expect(await main([join(root, "index.html"), "--root", root], deps)).toBe(0);
        expect(atSpawn).toEqual([{ int: before.int + 1, term: before.term + 1 }]);
        expect(handlerCounts()).toEqual(before);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe("startBin perf", () => {
  let root: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "moku-cli-perf-")));
    await writeFile(join(root, "a.jsonl"), perfLogText());
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("--help lists the three perf lines", async () => {
    const { deps, lines } = createDeps();
    await startBin(["--help"], deps);
    const text = lines.join("\n");
    expect(text).toContain(
      "moku-editor perf [--device SERIAL] [--lan] [--port 47600] [--out DIR] [--every 10] [--no-ui]"
    );
    expect(text).toContain(
      'moku-editor perf mark "<label>" | perf summary <log.jsonl> | perf compare <a.jsonl> <b.jsonl>'
    );
    expect(text).toContain(
      "perf        the --device phone over adb reverse (--lan: by pairing code)"
    );
  });

  it("dispatches perf mark, perf summary and perf compare to the perf deps", async () => {
    const { deps, lines } = createDeps();
    const perf = perfDeps({ cwd: () => root, readText: path => readFile(path, "utf8") });
    const log = join(root, "a.jsonl");
    await expect(startBin(["perf", "mark", "boss"], { ...deps, perf })).resolves.toEqual({
      code: 1
    });
    expect(lines.join("\n")).toContain("No moku-editor perf runs in this folder");
    await expect(startBin(["perf", "summary", log], { ...deps, perf })).resolves.toEqual({
      code: 0
    });
    expect(lines.join("\n")).toContain("SM-A266B · webgpu");
    await expect(startBin(["perf", "compare", log, log], { ...deps, perf })).resolves.toEqual({
      code: 0
    });
    expect(lines.join("\n")).toContain("Compare A a.jsonl → B a.jsonl");
  });

  it("prints a bad perf switch as two lines with the usage, exit 2", async () => {
    const { deps, lines } = createDeps();
    await expect(startBin(["perf", "--every", "0"], deps)).resolves.toEqual({ code: 2 });
    expect(lines[0]).toBe(
      "  ✗ [moku-editor] perf --every must be an integer 1-3600 (seconds).\n  Run moku-editor perf --every 10."
    );
    expect(lines.join("\n")).toContain("Usage: moku-editor");
  });

  it("main catches a SIGINT during a perf start: the run stops once started, exits 0 and leaves no .moku/perf.json", async () => {
    const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const { deps, lines } = createDeps();
    const perf = perfDeps({
      cwd: () => root,
      pid: process.pid,
      appIdOf: async () => {
        // Ctrl+C mid-start, before the bin's own handlers exist.
        process.emit("SIGINT");
        return undefined;
      },
      extraConfig: { collector: { adb: "/no/adb" } }
    });
    expect(await main(["perf", "--port", "0", "--no-ui"], { ...deps, perf })).toBe(0);
    await vi.waitFor(() => expect(deps.exit).toHaveBeenCalledWith(0));
    expect(lines.join("\n")).toContain("moku editor  perf");
    expect(lines.join("\n")).toContain("stopped");
    expect(existsSync(join(root, ".moku/perf.json"))).toBe(false);
    process.emit("SIGINT");
    process.emit("SIGTERM");
    expect(deps.exit).toHaveBeenCalledTimes(1);
    expect(process.listenerCount("SIGINT")).toBe(before.int);
    expect(process.listenerCount("SIGTERM")).toBe(before.term);
  });
});
