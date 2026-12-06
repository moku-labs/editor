import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FolderWatch, isPageSource, watchPageSources } from "../../dev-watch";

// ─────────────────────────────────────────────────────────────────────────────
// F307 b: a new .dev.ts (or scenario) rewrites the engine page without a restart
// ─────────────────────────────────────────────────────────────────────────────

/** The listener the fake watch got, and whether it was closed. */
type Fake = {
  readonly watch: FolderWatch;
  emit(file: string | undefined): void;
  closed(): boolean;
};

/**
 * A fake recursive folder watch.
 *
 * @returns The watch and its handle.
 */
function fakeWatch(): Fake {
  let listener: ((file: string | undefined) => void) | undefined;
  let isClosed = false;
  return {
    watch: (_folder, onChange) => {
      listener = onChange;
      return {
        close: () => {
          isClosed = true;
        }
      };
    },
    emit: file => listener?.(file),
    closed: () => isClosed
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("isPageSource", () => {
  it("is a .dev.ts module or a scenario file, never one inside node_modules or a dot folder", () => {
    expect(isPageSource("features/board/board.dev.ts")).toBe(true);
    expect(isPageSource("tests/scenarios/full.ts")).toBe(true);
    expect(isPageSource("features/board/board.ts")).toBe(false);
    expect(isPageSource("node_modules/x/a.dev.ts")).toBe(false);
    expect(isPageSource(".moku/main.ts")).toBe(false);
    expect(isPageSource(String.raw`features\pass\pass.dev.ts`)).toBe(true);
  });
});

describe("watchPageSources", () => {
  it("rewrites the page once after a burst of .dev.ts events", async () => {
    const fake = fakeWatch();
    const rewrite = vi.fn(() => Promise.resolve());
    watchPageSources("/g", rewrite, { watch: fake.watch, onError: vi.fn() });

    fake.emit("features/pass/pass.dev.ts");
    fake.emit("features/pass/pass.dev.ts");
    expect(rewrite).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(rewrite).toHaveBeenCalledTimes(1);
  });

  it("rewrites the page when a scenario of tests/scenarios appears", async () => {
    const fake = fakeWatch();
    const rewrite = vi.fn(() => Promise.resolve());
    watchPageSources("/g", rewrite, { watch: fake.watch, onError: vi.fn() });

    fake.emit("tests/scenarios/rich.ts");
    await vi.runAllTimersAsync();
    expect(rewrite).toHaveBeenCalledTimes(1);
  });

  it("ignores files that are not page sources", async () => {
    const fake = fakeWatch();
    const rewrite = vi.fn(() => Promise.resolve());
    watchPageSources("/g", rewrite, { watch: fake.watch, onError: vi.fn() });

    fake.emit("features/pass/pass.ts");
    fake.emit(".moku/main.ts");
    fake.emit(undefined);
    await vi.runAllTimersAsync();
    expect(rewrite).not.toHaveBeenCalled();
  });

  it("a failed rewrite is one warning and the watch goes on", async () => {
    const fake = fakeWatch();
    const onError = vi.fn();
    const rewrite = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("[game] bad"))
      .mockResolvedValue(undefined);
    watchPageSources("/g", rewrite, { watch: fake.watch, onError });

    fake.emit("a.dev.ts");
    await vi.runAllTimersAsync();
    expect(onError).toHaveBeenCalledWith("[game] bad");

    fake.emit("b.dev.ts");
    await vi.runAllTimersAsync();
    expect(rewrite).toHaveBeenCalledTimes(2);
  });

  it("close stops the watch and a pending rewrite", async () => {
    const fake = fakeWatch();
    const rewrite = vi.fn(() => Promise.resolve());
    const watcher = watchPageSources("/g", rewrite, { watch: fake.watch, onError: vi.fn() });

    fake.emit("a.dev.ts");
    watcher.close();
    await vi.runAllTimersAsync();
    expect(rewrite).not.toHaveBeenCalled();
    expect(fake.closed()).toBe(true);
  });
});
