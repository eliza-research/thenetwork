import { expect, test, vi } from "vitest";
import { Window } from "happy-dom";
import { installDom } from "./dom.ts";

test("a state named like an Object member paints with the fallback ink", async () => {
  const window = new Window({ url: "http://127.0.0.1/" });
  const restoreDom = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  try {
    const { memberPaint, oppInk } = await import("../web/graph.ts");
    expect(oppInk({ source: "real", state: "constructor" } as never)).toBe("muted");
    expect(oppInk({ source: "real", state: "toString" } as never)).toBe("muted");
    expect(oppInk({ source: "real", state: "INVITING" } as never)).toBe("warn");
    const member = { joined: true, state: "constructor", city: "nyc", counters: { meetings: 0, accepted: 0, proposals: 0 } };
    expect(memberPaint(member as never, "state")).toEqual({ ink: "primary", alpha: 1 });
  } finally {
    restoreDom();
    await window.happyDOM.close();
    vi.restoreAllMocks();
  }
});
