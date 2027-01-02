import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LanesController, useLanesPage } from "../src/hooks/useLanesPage.ts";

function installDom(): () => void {
  const win = new Window({ url: "https://ntwrk.party/lanes" });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "history",
    "HTMLElement",
    "Node",
    "Event",
  ] as const;
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const actPrev = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const values: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    location: win.location,
    history: win.history,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
  };
  for (const key of keys) {
    Object.defineProperty(globalThis, key, { value: values[key], writable: true, configurable: true });
  }
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, writable: true, configurable: true });
  return () => {
    void win.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    if (actPrev) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actPrev);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  };
}

describe("useLanesPage hardening", () => {
  let cleanupDom: () => void;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    cleanupDom = installDom();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    cleanupDom();
  });

  it("filters disallowed/duplicate domains on edit and load and ignores non-string tags", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("/api/me/domains") && (!init?.method || init.method === "GET")) {
          return Promise.resolve(
            Response.json({
              hasAccount: true,
              held: false,
              isMinor: true,
              enabledDomains: ["friendship", "love", "friendship"],
              availableDomains: ["friendship"],
              tags: ["interest:bouldering", 42, null, "interest:wine"],
            }),
          );
        }
        return Promise.resolve(Response.json({ mode: "otp" }));
      }),
    );

    let ctrl!: LanesController;
    function Harness() {
      ctrl = useLanesPage({ siteKey: "" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.selectedDomains).toEqual(["friendship"]);
    expect(ctrl.selectedTags).toEqual(["interest:bouldering"]);

    act(() => {
      ctrl.onSelectedDomainsChange(["friendship", "love", "career", "friendship"]);
    });
    expect(ctrl.selectedDomains).toEqual(["friendship"]);

    act(() => {
      ctrl.onSelectedTagsChange?.(["interest:bouldering", 123 as unknown as string]);
    });
    expect(ctrl.selectedTags).toEqual(["interest:bouldering"]);
  });

  it("does not commit stale state updates when readLanes resolves after unmount", async () => {
    let resolveLoad!: (resp: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => { resolveLoad = resolve; })),
    );

    let renders = 0;
    function Harness() {
      renders += 1;
      useLanesPage({ siteKey: "" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    const rendersBeforeUnmount = renders;

    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveLoad(
        Response.json({
          hasAccount: true,
          held: false,
          enabledDomains: ["friendship"],
          availableDomains: ["friendship"],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renders).toBe(rendersBeforeUnmount);
  });
});
