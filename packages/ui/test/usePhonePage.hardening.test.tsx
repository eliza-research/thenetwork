import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PhoneController, usePhonePage } from "../src/hooks/usePhonePage.ts";

function installDom(path = "/phone"): () => void {
  const win = new Window({ url: `https://ntwrk.party${path}` });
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

describe("usePhonePage hardening", () => {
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

  it("clears prior member phone fields and codes on 401 so a subsequent member cannot see them", async () => {
    let signedIn = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/api/me")) {
          return Promise.resolve(signedIn ? Response.json({ phoneMasked: "***0101" }) : Response.json({ error: "unauthorized" }, { status: 401 }));
        }
        if (url.endsWith("/api/auth/mode")) {
          return Promise.resolve(Response.json({ otp: true, cloud: false }));
        }
        if (url.endsWith("/api/auth/otp/start")) {
          return Promise.resolve(Response.json({ ok: true }));
        }
        if (url.endsWith("/api/auth/otp/verify")) {
          signedIn = true;
          return Promise.resolve(Response.json({ ok: true }));
        }
        if (url.endsWith("/api/me/phone/start")) {
          return Promise.resolve(Response.json({ ok: true }));
        }
        if (url.endsWith("/api/me/phone/confirm")) {
          signedIn = false;
          return Promise.resolve(Response.json({ error: "unauthorized" }, { status: 401 }));
        }
        return Promise.resolve(Response.json({ error: "unexpected" }, { status: 404 }));
      }),
    );

    let ctrl!: PhoneController;
    function Harness() {
      ctrl = usePhonePage({ siteKey: "" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("PhoneSignIn");

    // Member A signs in
    act(() => {
      ctrl.onPhoneChange("2125550101");
    });
    await act(async () => {
      ctrl.onSubmitPhone();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      ctrl.onCodeChange("123456");
    });
    await act(async () => {
      ctrl.onSubmitCode();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("PhoneNewNumber");

    // Member A starts a phone change and enters a code, then session expires (401)
    act(() => {
      ctrl.onNewNumberChange("2125550102");
    });
    await act(async () => {
      ctrl.onSubmitNewNumber();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      ctrl.onChangeCodeChange("654321");
    });
    await act(async () => {
      ctrl.onSubmitChangeCode();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.page.screen).toBe("PhoneSignIn");
    expect(ctrl.phone).toBe("");
    expect(ctrl.code).toBe("");
    expect(ctrl.newNumber).toBe("");
    expect(ctrl.changeCode).toBe("");
    expect(ctrl.newNumberShown).toBe("");

    // Member B signs in on the same page — must not see Member A's newNumber
    act(() => {
      ctrl.onPhoneChange("2125550103");
    });
    await act(async () => {
      ctrl.onSubmitPhone();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      ctrl.onCodeChange("111111");
    });
    await act(async () => {
      ctrl.onSubmitCode();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.page.screen).toBe("PhoneNewNumber");
    expect(ctrl.newNumber).toBe("");
    expect(ctrl.changeCode).toBe("");
  });

  it("ignores late session responses after unmount", async () => {
    let resolveSession!: (resp: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => { resolveSession = resolve; })),
    );

    let ctrl!: PhoneController;
    function Harness() {
      ctrl = usePhonePage({ siteKey: "" });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctrl.page.screen).toBe("PhoneLoading");

    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveSession(Response.json({ ok: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctrl.page.screen).toBe("PhoneLoading");
  });

  it("loads cleanly under React StrictMode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/api/me")) return Promise.resolve(Response.json({ phoneMasked: "***0101" }));
        return Promise.resolve(Response.json({ otp: true, cloud: false }));
      }),
    );

    let ctrl!: PhoneController;
    function Harness() {
      ctrl = usePhonePage({ siteKey: "" });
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

    expect(ctrl.page.screen).toBe("PhoneNewNumber");
  });
});
