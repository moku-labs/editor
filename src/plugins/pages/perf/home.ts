/**
 * @file pages perf sub-domain — `/` of the device port: a sentence instead of a 404, so the tools
 * page's game frame says why no game is there, or names the linked phone the game runs on. The
 * page reloads itself every few seconds, so the frame follows a phone linking or leaving.
 */
import type { LinkedDevice } from "../../hub/types";

/**
 * What the page reads of a linked phone: its model (null when it sent none) and whether it is
 * connected now.
 *
 * @example
 * ```ts
 * const phone: HomeDevice = { model: "iPhone14,3", online: true };
 * ```
 */
export type HomeDevice = Pick<LinkedDevice, "model" | "online">;

/** The head of the page: the title and a reload every 3 s (no script: the CSP allows none). */
const HEAD =
  '<!doctype html><title>moku-editor perf</title><meta http-equiv="refresh" content="3">';

/** The sentence while no phone is online. */
const NO_GAME =
  "<p>No game is served here. " +
  "Phones connect to this port; the tools page shows them in its device strip.</p>";

/** The name of an online phone that sent no model. */
const UNNAMED = "a linked phone";

/**
 * Escapes the HTML specials of a model name.
 *
 * @param text - The raw text.
 * @returns The text safe inside an HTML element.
 * @example
 * ```ts
 * escapeHtml("<b>&"); // "&lt;b&gt;&amp;"
 * ```
 */
function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The body of the page: the phones the game runs on, or the no-game sentence.
 *
 * @param devices - The linked phones.
 * @returns The `<p>` of the page.
 * @example
 * ```ts
 * bodyOf([{ model: "iPhone14,3", online: true }]); // "<p>The game runs on iPhone14,3. …</p>"
 * ```
 */
function bodyOf(devices: readonly HomeDevice[]): string {
  const names = devices
    .filter(device => device.online)
    .map(device => escapeHtml(device.model ?? UNNAMED));
  if (names.length === 0) return NO_GAME;

  return (
    `<p>The game runs on ${names.join(" and ")}. ` +
    "This computer serves no game of its own: the device strip and Mission control show the phone live.</p>"
  );
}

/**
 * The page for `/` of the device port, built at request time: no script, no cache.
 *
 * @param devices - The linked phones (`editor.hub.devices()`); none by default.
 * @returns A fresh 200 HTML response.
 * @example
 * ```ts
 * await editor.hub.listenDevices({ confirm, routes: { "/": () => noGamePage(editor.hub.devices()) } });
 * ```
 */
export function noGamePage(devices: readonly HomeDevice[] = []): Response {
  return new Response(HEAD + bodyOf(devices), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'",
      "x-content-type-options": "nosniff"
    }
  });
}
