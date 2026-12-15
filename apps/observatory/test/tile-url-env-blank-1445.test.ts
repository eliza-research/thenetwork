import { Window } from "happy-dom";
import { expect, test } from "vitest";
import { installDom } from "./dom.ts";

test("resolveTileUrl trims the env tile url and falls back when it is blank", async () => {
  const window = new Window({ url: "http://127.0.0.1/" });
  const restoreDom = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  });
  try {
    const { resolveTileUrl } = await import("../web/map.ts");
    expect(resolveTileUrl("  /tiles/{z}/{x}/{y}.png  ")).toBe("/tiles/{z}/{x}/{y}.png");
    expect(resolveTileUrl("   ")).toBe("/api/tiles/{z}/{x}/{y}.svg");
    expect(resolveTileUrl()).toBe("/api/tiles/{z}/{x}/{y}.svg");
  } finally {
    await window.happyDOM.close();
    restoreDom();
  }
});
