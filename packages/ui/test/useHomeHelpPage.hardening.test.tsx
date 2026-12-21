import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HomeHelpController, useHomeHelpPage } from "../src/hooks/useHomeHelpPage.ts";

const PLAN_A = `hh_${"a".repeat(32)}`;
const PLAN_B = `hh_${"b".repeat(32)}`;

function installDom(hash = `#${PLAN_A}-1`): () => void {
  const win = new Window({ url: `https://ntwrk.party/home-help${hash}` });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "history",
    "sessionStorage",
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
    sessionStorage: win.sessionStorage,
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

describe("useHomeHelpPage hardening", () => {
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

  it("clears draft address on 401 session expiry so a subsequent user cannot see it", async () => {
    let signedIn = 1;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/api/me") {
          return Promise.resolve(signedIn > 0 ? Response.json({ phoneMasked: "***1234" }) : new Response("{}", { status: 401 }));
        }
        if (url === "/api/auth/mode") {
          return Promise.resolve(Response.json({ mode: "otp" }));
        }
        if (url === "/api/auth/otp/start") {
          return Promise.resolve(Response.json({ ok: true }));
        }
        if (url === "/api/auth/otp/verify") {
          signedIn = 2;
          return Promise.resolve(Response.json({ ok: true }));
        }
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { action?: string };
        if (body.action === "status") {
          return signedIn === 1
            ? Promise.resolve(Response.json({ ok: true, role: "requester", addressSaved: false }))
            : Promise.resolve(new Response(JSON.stringify({}), { status: 503 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
      }),
    );

    let ctrl!: HomeHelpController;
    function Harness() {
      ctrl = useHomeHelpPage({ siteKey: "" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      ctrl.onAddressChange("742 Evergreen Terrace (User A)");
    });
    expect(ctrl.address).toBe("742 Evergreen Terrace (User A)");

    await act(async () => {
      ctrl.onSubmitAddress();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.page.screen).toBe("HelpSignIn");
    expect(ctrl.address).toBe("");
    expect(ctrl.revealedAddress).toBe("");
  });

  it("reloads the active plan link when the URL fragment changes via hashchange", async () => {
    const seenIds: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "/api/me") {
          return Promise.resolve(Response.json({ phoneMasked: "***1234" }));
        }
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { id?: string; revision?: number };
        if (body.id) seenIds.push(`${body.id}-${body.revision}`);
        return Promise.resolve(Response.json({ ok: true, role: "requester", addressSaved: false }));
      }),
    );

    let ctrl!: HomeHelpController;
    function Harness() {
      ctrl = useHomeHelpPage({ siteKey: "" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seenIds).toEqual([`${PLAN_A}-1`]);

    act(() => {
      ctrl.onAddressChange("Old plan draft");
    });

    await act(async () => {
      window.location.hash = `#${PLAN_B}-2`;
      window.dispatchEvent(new Event("hashchange"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(seenIds).toEqual([`${PLAN_A}-1`, `${PLAN_B}-2`]);
    expect(ctrl.address).toBe("");
  });
});
