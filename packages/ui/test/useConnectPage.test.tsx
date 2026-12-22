import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectPageView } from "../src/components/ConnectPageView.tsx";
import { type ConnectController, useConnectPage } from "../src/hooks/useConnectPage.ts";

function installDom(url: string): () => void {
  const win = new Window({ url });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "history",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "SVGElement",
    "Node",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "getComputedStyle",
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
    HTMLInputElement: win.HTMLInputElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLFormElement: win.HTMLFormElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    MouseEvent: win.MouseEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useConnectPage & ConnectPageView simplified Google OAuth completion UX", () => {
  let cleanupDom: () => void;
  let container: HTMLDivElement;
  let root: Root;

  const mountWithUrl = (url: string) => {
    cleanupDom = installDom(url);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  };

  beforeEach(() => {
    cleanupDom = () => {};
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    vi.unstubAllGlobals();
    cleanupDom();
  });

  it("renders a single clean Connect Google flow with NO 3-radio sync mode picker and defaults unconditionally to continuous proposals + Gmail & Calendar", async () => {
    mountWithUrl("https://ntwrk.party/connect");
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const assignSpy = vi.spyOn(window.location, "assign").mockImplementation(() => {});

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ url, method, body });
        if (url === "/api/sources" && method === "GET") {
          return Promise.resolve(Response.json({
            ok: true,
            hasAccount: true,
            held: false,
            adultsOnly: false,
            sources: [],
            pendingBatches: [],
          }));
        }
        if (url === "/api/sources/google/start" && method === "POST") {
          return Promise.resolve(Response.json({
            ok: true,
            url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
            source: {
              id: "src-1",
              provider: "google",
              scopes: ["google.calendar.read", "google.gmail.triage"],
              syncMode: "continuous_proposals",
              status: "pending",
              lastSyncedAt: null,
            },
          }));
        }
        return Promise.resolve(Response.json({}, { status: 404 }));
      }),
    );

    let latest: ConnectController | undefined;
    function Harness() {
      const controller = useConnectPage({ siteKey: "" });
      latest = controller;
      return <ConnectPageView {...controller} />;
    }

    act(() => {
      root.render(<Harness />);
    });
    await flushMicrotasks();

    expect(latest?.screen).toBe("Ready");
    expect(container.querySelectorAll('input[name="syncMode"]')).toHaveLength(0);
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(0);
    expect(container.textContent).not.toContain("One-time review");
    expect(container.textContent).not.toContain("Ongoing proposals");
    expect(container.textContent).not.toContain("Scheduling free/busy only");
    expect(container.textContent).toContain("Connect Google (Gmail & Calendar) so The Network learns what you're into and handles scheduling automatically. Disconnect anytime.");
    expect(container.textContent).toContain("Not connected");
    expect(Array.from(container.querySelectorAll("button")).map((b) => b.textContent?.trim())).toEqual(["Connect Google"]);

    act(() => {
      latest?.onConnectGoogle();
    });
    await flushMicrotasks();

    const startCall = calls.find((c) => c.url === "/api/sources/google/start");
    expect(startCall).toBeDefined();
    expect(startCall?.body).toEqual({
      capabilities: ["google.calendar.read", "google.gmail.triage"],
      syncMode: "continuous_proposals",
    });
    expect(assignSpy).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?state=abc");
  });

  it("calls POST /api/sources/google/complete with connection_id on OAuth return, clears URL params, and renders Connected + Sync now + staged suggestions", async () => {
    const connId = "11111111-2222-4333-8444-555555555555";
    const batchId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    mountWithUrl(`https://ntwrk.party/connect?connected=google&google_connected=true&platform=google&connection_id=${connId}`);
    const order: string[] = [];
    const completeBodies: Array<Record<string, unknown>> = [];
    let syncCalled = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        order.push(`${method} ${url}`);
        if (url === "/api/sources/google/complete" && method === "POST") {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          completeBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
          return Promise.resolve(Response.json({
            ok: true,
            status: "connected",
            batchId,
            suggestionCount: 1,
            source: {
              id: "src-1",
              provider: "google",
              scopes: ["google.calendar.read", "google.gmail.triage"],
              syncMode: "continuous_proposals",
              status: "connected",
              lastSyncedAt: "2026-12-21T20:00:00.000Z",
            },
          }));
        }
        if (url === "/api/sources/google/sync" && method === "POST") {
          syncCalled = true;
          return Promise.resolve(Response.json({
            ok: true,
            status: "connected",
            batchId: null,
            suggestionCount: 0,
            source: {
              id: "src-1",
              provider: "google",
              scopes: ["google.calendar.read", "google.gmail.triage"],
              syncMode: "continuous_proposals",
              status: "connected",
              lastSyncedAt: "2026-12-21T20:05:00.000Z",
            },
          }));
        }
        if (url === "/api/sources" && method === "GET") {
          return Promise.resolve(Response.json({
            ok: true,
            hasAccount: true,
            held: false,
            adultsOnly: false,
            sources: [{
              id: "src-1",
              provider: "google",
              scopes: ["google.calendar.read", "google.gmail.triage"],
              syncMode: "continuous_proposals",
              status: "connected",
              lastSyncedAt: "2026-12-21T20:00:00.000Z",
            }],
            pendingBatches: [{
              batchId,
              app: "ntwrk",
              revision: 1,
              expiresAt: "2026-12-22T20:00:00.000Z",
              pendingCount: 1,
            }],
          }));
        }
        if (url === `/api/profile-suggestions/${batchId}` && method === "GET") {
          return Promise.resolve(Response.json({
            ok: true,
            batch: {
              id: batchId,
              revision: 1,
              expiresAt: "2026-12-22T20:00:00.000Z",
              suggestions: [{
                id: "sug-1",
                source: "google_calendar",
                observedAt: "2026-12-21T18:00:00.000Z",
                kind: "interest",
                value: "Weekly Wednesday evening ceramics class",
                tags: ["ceramics"],
                confidence: 0.9,
                scope: "matchable",
              }],
            },
          }));
        }
        return Promise.resolve(Response.json({}, { status: 404 }));
      }),
    );

    let latest: ConnectController | undefined;
    function Harness() {
      const controller = useConnectPage({ siteKey: "" });
      latest = controller;
      return <ConnectPageView {...controller} />;
    }

    act(() => {
      root.render(<Harness />);
    });
    await flushMicrotasks();

    // Complete MUST run before GET /api/sources
    expect(order[0]).toBe("POST /api/sources/google/complete");
    expect(order[1]).toBe("GET /api/sources");
    expect(completeBodies[0]?.connectionId).toBe(connId);
    expect(window.location.search).toBe("");

    expect(latest?.screen).toBe("Ready");
    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("Sync now");
    expect(container.textContent).toContain("Disconnect");
    expect(container.textContent).toContain("Review before saving");
    expect(container.querySelectorAll('input[name="syncMode"]')).toHaveLength(0);
    const input = container.querySelector<HTMLInputElement>('input[type="text"]');
    expect(input?.value).toBe("Weekly Wednesday evening ceramics class");

    act(() => {
      latest?.onSyncNow();
    });
    await flushMicrotasks();

    expect(syncCalled).toBe(true);
    expect(latest?.notice).toContain("Synced with Google");
  });
});
