import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PhotosMineController, usePhotosMinePage } from "../src/hooks/usePhotosMinePage.ts";

const VALID_TOKEN = `${"a".repeat(42)}A`;
const SHARE_REF = `${"b".repeat(42)}E`;

function installDom(hash = `#${VALID_TOKEN}`): () => void {
  const win = new Window({ url: `https://ntwrk.party/photos/mine${hash}` });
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

function makeOpenResponse() {
  return Response.json({
    purpose: "mine",
    photos: [
      {
        n: 1,
        label: "Coffee",
        addedOn: "2026-12-01",
        access: [{ firstName: "Maya", state: "ready", shareRef: SHARE_REF }],
      },
      {
        n: 2,
        label: "Park",
        addedOn: "2026-12-02",
        access: [],
      },
    ],
  });
}

describe("usePhotosMinePage hardening", () => {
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

  it("revokes late-arriving blob URLs after unmount and stops fetching subsequent photos", async () => {
    let resolveImg!: (resp: Response) => void;
    let imageFetchCount = 0;
    const created: string[] = [];
    const revoked: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:mine-${created.length + 1}`;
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
        if (url.endsWith("/image")) {
          imageFetchCount += 1;
          return new Promise<Response>((resolve) => {
            resolveImg = resolve;
          });
        }
        return Promise.resolve(makeOpenResponse());
      }),
    );

    let ctrl!: PhotosMineController;
    function Harness() {
      ctrl = usePhotosMinePage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.photos).toHaveLength(2);
    expect(imageFetchCount).toBe(1);

    // Unmount while photo 1 image fetch is still pending
    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveImg(new Response(new Blob(["img1"], { type: "image/jpeg" }), { status: 200, headers: { "content-type": "image/jpeg" } }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(created).toEqual(["blob:mine-1"]);
    expect(revoked).toContain("blob:mine-1");
    expect(imageFetchCount).toBe(1);
  });

  it("ignores inherited prototype keys in onTakeBack and revokes stale in-flight images on take-back", async () => {
    const answerUrls: string[] = [];
    const imageResolvers: Array<(resp: Response) => void> = [];
    const created: string[] = [];
    const revoked: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:mine-${created.length + 1}`;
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
        if (url.endsWith("/image")) {
          return new Promise<Response>((resolve) => {
            imageResolvers.push(resolve);
          });
        }
        if (url.endsWith("/answer")) {
          answerUrls.push(url);
          return Promise.resolve(Response.json({ state: "taken_back" }));
        }
        return Promise.resolve(makeOpenResponse());
      }),
    );

    let ctrl!: PhotosMineController;
    function Harness() {
      ctrl = usePhotosMinePage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Prototype key must be ignored
    await act(async () => {
      ctrl.onTakeBack("toString");
      await Promise.resolve();
    });
    expect(answerUrls).toEqual([]);

    // Trigger valid take-back while first image fetch is still in flight
    await act(async () => {
      ctrl.onTakeBack(SHARE_REF);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(answerUrls).toHaveLength(1);
    expect(imageResolvers).toHaveLength(2);

    // Resolve the stale first-generation image fetch — its object URL must be revoked immediately
    await act(async () => {
      imageResolvers[0]?.(new Response(new Blob(["stale"], { type: "image/jpeg" }), { status: 200, headers: { "content-type": "image/jpeg" } }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.images[1]?.tile).toBe("TileLoading");
    expect(revoked).toContain("blob:mine-1");
  });

  it.each([
    [200, { state: "nothing_open" }],
    [503, { error: "unreachable" }],
    [400, { error: "invalid" }],
  ])("keeps loading current photos when take-back returns %i without closing or reloading", async (status, body) => {
    const imageResolvers: Array<(resp: Response) => void> = [];
    const created: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:mine-${created.length + 1}`;
      created.push(id);
      return id;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const fetchStub = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/image")) {
        return new Promise<Response>((resolve) => {
          imageResolvers.push(resolve);
        });
      }
      if (url.endsWith("/answer")) return Promise.resolve(Response.json(body, { status }));
      return Promise.resolve(makeOpenResponse());
    });
    vi.stubGlobal("fetch", fetchStub);

    let ctrl!: PhotosMineController;
    function Harness() {
      ctrl = usePhotosMinePage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(imageResolvers).toHaveLength(1);

    await act(async () => {
      ctrl.onTakeBack(SHARE_REF);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("HoldingsList");

    await act(async () => {
      imageResolvers[0]?.(new Response(new Blob(["img1"], { type: "image/jpeg" }), { status: 200, headers: { "content-type": "image/jpeg" } }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.images[1]?.tile).toBe("TileShown");
    expect(imageResolvers).toHaveLength(2);
  });

  it("opens a valid My Photos link under React StrictMode without losing the one-time fragment", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/image")) return Promise.resolve(new Response(null, { status: 404 }));
        return Promise.resolve(makeOpenResponse());
      }),
    );

    let ctrl!: PhotosMineController;
    function Harness() {
      ctrl = usePhotosMinePage();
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
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("HoldingsList");
    expect(ctrl.photos).toHaveLength(2);
  });
});
