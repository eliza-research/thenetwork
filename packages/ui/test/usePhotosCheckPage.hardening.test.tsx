import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PhotosCheckController, usePhotosCheckPage } from "../src/hooks/usePhotosCheckPage.ts";

const VALID_TOKEN = `${"a".repeat(42)}A`;

function installDom(hash = `#${VALID_TOKEN}`): () => void {
  const win = new Window({ url: `https://ntwrk.party/photos/check${hash}` });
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
    purpose: "check",
    toFirstName: "Maya",
    notice: "Review before sharing with {{recipient}}",
    revision: 1,
    photos: [{ n: 1, label: "Coffee", addedOn: "2026-12-01", shared: false }],
    proposed: [1],
  });
}

describe("usePhotosCheckPage hardening", () => {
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

  it("does not allocate leaked object URLs when an in-flight photo load finishes after unmount", async () => {
    let resolveBlob!: (resp: Response) => void;
    const blobPending = new Promise<Response>((resolve) => {
      resolveBlob = resolve;
    });

    const created: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:photo-${created.length + 1}`;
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
        if (url.endsWith("/image")) return blobPending;
        return Promise.resolve(makeOpenResponse());
      }),
    );

    let ctrl!: PhotosCheckController;
    function Harness() {
      ctrl = usePhotosCheckPage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.photos).toHaveLength(1);

    // Unmount before the in-flight photo blob resolves
    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveBlob(new Response(new Blob(["img"], { type: "image/jpeg" }), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(created).toEqual([]);
    expect(revoked).toEqual([]);
  });

  it("revokes replaced object URLs during concurrent onLoadAgain and ignores onPhotoShown without src", async () => {
    const resolvers: Array<(resp: Response) => void> = [];
    const created: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const id = `blob:photo-${created.length + 1}`;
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
            resolvers.push(resolve);
          });
        }
        return Promise.resolve(makeOpenResponse());
      }),
    );

    let ctrl!: PhotosCheckController;
    function Harness() {
      ctrl = usePhotosCheckPage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // onPhotoShown before src exists must not mark photo as shown
    act(() => {
      ctrl.onPhotoShown(1);
    });
    expect(ctrl.photos[0]?.state).toBe("loading");

    // Trigger a second concurrent load before the first blob resolves
    act(() => {
      ctrl.onLoadAgain();
    });
    expect(resolvers.length).toBe(2);

    await act(async () => {
      resolvers[0]?.(new Response(new Blob(["first"], { type: "image/jpeg" }), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
      resolvers[1]?.(new Response(new Blob(["second"], { type: "image/jpeg" }), { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(created).toEqual(["blob:photo-1", "blob:photo-2"]);
    expect(revoked).toContain("blob:photo-1");
    expect(ctrl.photos[0]?.src).toBe("blob:photo-2");
  });
});
