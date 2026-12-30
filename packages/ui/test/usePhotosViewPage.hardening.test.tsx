import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PhotosViewController, usePhotosViewPage } from "../src/hooks/usePhotosViewPage.ts";

const TOKEN_A = `${"a".repeat(42)}A`;
const TOKEN_B = `${"b".repeat(42)}E`;

function installDom(hash = `#${TOKEN_A}`): () => void {
  const win = new Window({ url: `https://ntwrk.party/photos/view${hash}` });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "history",
    "HTMLElement",
    "Node",
    "Event",
    "HashChangeEvent",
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
    HashChangeEvent: win.HashChangeEvent,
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

function readToken(init: RequestInit | undefined): string {
  if (typeof init?.body !== "string") return "";
  const parsed: unknown = JSON.parse(init.body);
  if (typeof parsed !== "object" || parsed === null || !("token" in parsed)) return "";
  return typeof parsed.token === "string" ? parsed.token : "";
}

describe("usePhotosViewPage hardening", () => {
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

  it("revokes late-arriving blob URLs after unmount and stops requesting subsequent photos", async () => {
    let resolveImg!: (resp: Response) => void;
    let imageCalls = 0;
    const created: string[] = [];
    const revoked: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:view-${created.length + 1}`;
      created.push(id);
      return id;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/open")) {
          return Promise.resolve(Response.json({ purpose: "view", count: 2, fromFirstName: "Sam" }));
        }
        imageCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveImg = resolve;
        });
      }),
    );

    let ctrl!: PhotosViewController;
    function Harness() {
      ctrl = usePhotosViewPage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("ViewTap");

    await act(async () => {
      ctrl.onTap();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(imageCalls).toBe(1);

    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveImg(new Response(new Blob(["img1"], { type: "image/jpeg" }), { status: 200, headers: { "content-type": "image/jpeg" } }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(created).toEqual(["blob:view-1"]);
    expect(revoked).toContain("blob:view-1");
    expect(imageCalls).toBe(1);
  });

  it("reloads the active offer on same-document hashchange so actions target the new token", async () => {
    const calls: Array<{ url: string; token: string }> = [];
    const created: string[] = [];
    const revoked: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:view-${created.length + 1}`;
      created.push(id);
      return id;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, token: readToken(init) });
        if (url.endsWith("/open")) {
          return Promise.resolve(Response.json({ purpose: "view", count: 1, fromFirstName: "Sam" }));
        }
        if (url.endsWith("/answer")) {
          return Promise.resolve(Response.json({ state: "reported" }));
        }
        return Promise.resolve(new Response(new Blob(["img"], { type: "image/jpeg" }), { status: 200, headers: { "content-type": "image/jpeg" } }));
      }),
    );

    let ctrl!: PhotosViewController;
    function Harness() {
      ctrl = usePhotosViewPage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      ctrl.onTap();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.photos).toHaveLength(1);

    await act(async () => {
      window.location.hash = `#${TOKEN_B}`;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(revoked).toContain("blob:view-1");
    expect(ctrl.page.screen).toBe("ViewTap");
    expect(ctrl.photos).toEqual([]);
    expect(window.location.hash).toBe("");

    await act(async () => {
      ctrl.onTap();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      ctrl.onAskReport();
      await Promise.resolve();
    });
    await act(async () => {
      ctrl.onReport();
      await Promise.resolve();
      await Promise.resolve();
    });

    const reportCall = calls.find((c) => c.url.endsWith("/answer"));
    expect(reportCall?.token).toBe(TOKEN_B);
  });

  it("opens a valid view link under React StrictMode without losing the one-time fragment", async () => {
    let ctrl!: PhotosViewController;
    function Harness() {
      ctrl = usePhotosViewPage();
      return null;
    }

    await act(async () => {
      root.render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.page.screen).toBe("ViewTap");
    expect(window.location.hash).toBe("");
  });
});
