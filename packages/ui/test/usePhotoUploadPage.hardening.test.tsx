import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PhotoUploadController, usePhotoUploadPage } from "../src/hooks/usePhotoUploadPage.ts";

const TOKEN_A = `${"a".repeat(42)}A`;
const TOKEN_B = `${"b".repeat(42)}E`;

function installDom(hash = `#${TOKEN_A}`): () => void {
  const win = new Window({ url: `https://ntwrk.party/photos/upload${hash}` });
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

function headerValue(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(name) ?? "";
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found ? found[1] : "";
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return v;
  }
  return "";
}

describe("usePhotoUploadPage hardening", () => {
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

  it("reloads the upload target on same-document hashchange and clears prior files and consent", async () => {
    const uploads: Array<{ token: string; consent: string }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const token = headerValue(init?.headers, "x-photo-upload-link");
        if (init?.method === "POST") {
          uploads.push({ token, consent: headerValue(init.headers, "x-photo-consent") });
          return Promise.resolve(Response.json({ stored: 1, refused: [] }));
        }
        const version = token === TOKEN_B ? "v2" : "v1";
        return Promise.resolve(
          Response.json({
            ok: true,
            consentRequired: true,
            consent: { text: `Consent ${version}`, version },
          }),
        );
      }),
    );

    let ctrl!: PhotoUploadController;
    function Harness() {
      ctrl = usePhotoUploadPage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.consentText).toBe("Consent v1");

    const fileA = new File(["imgA"], "a.jpg", { type: "image/jpeg" });
    act(() => {
      ctrl.onChoose([fileA]);
      ctrl.onConsentChange(true);
    });
    expect(ctrl.fileNames).toEqual(["a.jpg"]);

    // Navigate to a new upload link in the same document
    await act(async () => {
      window.location.hash = `#${TOKEN_B}`;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.consentText).toBe("Consent v2");
    expect(ctrl.fileNames).toEqual([]);
    expect(window.location.hash).toBe("");

    const fileB = new File(["imgB"], "b.jpg", { type: "image/jpeg" });
    act(() => {
      ctrl.onChoose([fileB]);
      ctrl.onConsentChange(true);
    });
    await act(async () => {
      ctrl.onUpload();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uploads).toEqual([{ token: TOKEN_B, consent: "v2" }]);
  });

  it("ignores late link-status responses after unmount", async () => {
    let resolveStatus!: (resp: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => { resolveStatus = resolve; })),
    );

    let ctrl!: PhotoUploadController;
    function Harness() {
      ctrl = usePhotoUploadPage();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("PhotoChecking");

    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveStatus(
        Response.json({
          ok: true,
          consentRequired: false,
          consent: { text: "Consent", version: "v1" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.page.screen).toBe("PhotoChecking");
    expect(ctrl.consentText).toBe("");
  });

  it("opens a valid upload link under React StrictMode without losing the one-time fragment", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            ok: true,
            consentRequired: false,
            consent: { text: "Strict consent", version: "v1" },
          }),
        ),
      ),
    );

    let ctrl!: PhotoUploadController;
    function Harness() {
      ctrl = usePhotoUploadPage();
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

    expect(ctrl.page.screen).toBe("PhotoPick");
    expect(ctrl.consentText).toBe("Strict consent");
    expect(window.location.hash).toBe("");
  });
});
