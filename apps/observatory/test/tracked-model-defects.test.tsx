// Regression tests for tracked whole-flow model defects in Observatory web:
// SYNC-REVEAL / SD-247, SD-470, SD-068, SD-246, SD-466, SD-070.
import { setTimeout as sleep } from "node:timers/promises";
import { act, createElement } from "react";
import { Window } from "happy-dom";
import { describe, expect, test } from "vitest";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import { signInView } from "../../../packages/core/src/generated/staffSignIn.ts";
import type { ConfigInfo, RevealGrant, SafetyInfo } from "../src/types.ts";
import { installDom } from "./dom.ts";

const NOW = Date.UTC(2026, 10, 22, 14, 0, 0);

function setInput(window: Window, input: { dispatchEvent(ev: unknown): boolean }, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

async function waitFor(predicate: () => boolean, label = "condition") {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("Observatory tracked model defects (SYNC-REVEAL/SD-247, SD-470, SD-068, SD-246, SD-466, SD-070)", () => {
  test("a current 401 retires delayed staff identity and snapshot reads before a same-token retry", async () => {
    const hold = (path: string) => ({ path, started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });
    let gate = hold("");
    let revoked = false;
    let sso = false;
    let role = "safety";
    let socket = Promise.withResolvers<(code: number) => void>();
    const api = await serveHttp({
      hostname: "127.0.0.1", port: 0,
      async fetch(req, server) {
        const url = new URL(req.url);
        const denied = revoked;
        if (url.pathname === gate.path) {
          gate.started.resolve();
          await gate.release.promise;
        }
        if (denied) return Response.json({ error: "unauthorized" }, { status: 401 });
        if (url.pathname === "/api/me") return Response.json({ id: "staff", roles: [role], apps: ["slop"], via: sso ? "sso" : "token", secondFactor: sso });
        if (url.pathname === "/api/mode") return Response.json({ mode: "real" });
        if (url.pathname === "/ws") return server.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 });
        if (url.pathname === "/api/ws-ticket") return sso ? Response.json({ ticket: "local" }) : Response.json({}, { status: 403 });
        if (url.pathname === "/api/state") return Response.json({
          env: { mode: "real", app: "slop", capabilities: { staffActions: true } },
          clock: { now: NOW, start: NOW, day: 1, playing: false, speed: 0, waitingForPlayer: false },
          version: 1, members: [{ id: "synthetic" }], opportunities: [], edges: [], feed: [], engineRuns: [],
        });
        return Response.json([]);
      },
      websocket: { open(ws) { socket.resolve(code => ws.close(code)); }, message() {} },
    });
    const window = new Window({ url: api.url.href });
    const restore = installDom(window, { window, document: window.document, location: window.location, history: window.history,
      localStorage: window.localStorage, sessionStorage: window.sessionStorage });
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
    const isolatedPath = "../web/store.ts?denied-snapshot";
    const { store } = await import(/* @vite-ignore */ isolatedPath) as typeof import("../web/store.ts");
    const view = () => signInView(store.signIn.phase);
    try {
      for (const path of ["/api/me", "/api/state"]) {
        const token = "fixture-staff";
        revoked = false;
        gate = hold("");
        store.setToken(token);
        await waitFor(() => !store.loading && store.members.has("synthetic"), "verified console");
        expect(view()).toBe("ShowConsole");
        gate = hold(path);
        const pending = store.load();
        await gate.started.promise;
        revoked = true;
        expect((await store.fetch("/api/config")).status).toBe(401);
        expect(view()).toBe("ShowTokenForm");
        gate.release.resolve();
        await pending;
        expect.soft(store.me, path).toBeUndefined();
        expect.soft(store.members.size, path).toBe(0);
        gate = hold("/api/me");
        store.setToken(token);
        expect.soft(view(), path).not.toBe("ShowConsole");
        gate.release.resolve();
        await waitFor(() => !store.loading && store.authNeeded, "rejected retry");
        expect(view()).toBe("ShowTokenForm");
      }
      sso = true;
      for (const code of [401, 4401, 4403]) {
        gate = hold("");
        revoked = false;
        socket = Promise.withResolvers<(code: number) => void>();
        store.setToken("");
        const close = await socket.promise;
        await waitFor(() => !store.loading && store.connected && store.members.has("synthetic"), "SSO console");
        expect(view()).toBe("ShowConsole");
        gate = hold("/api/me");
        if (code === 401) {
          revoked = true;
          expect((await store.fetch("/api/config")).status).toBe(401);
        } else {
          if (code === 4403) role = "analyst";
          close(code);
          await waitFor(() => !store.connected, "socket closed");
        }
        expect.soft(view(), String(code)).toBe(code === 4403 ? "ShowLoading" : "ShowAccessLink");
        expect.soft(store.me, String(code)).toBeUndefined();
        expect.soft(store.members.size, String(code)).toBe(0);
        gate.release.resolve();
        await waitFor(() => !store.loading, "identity recheck");
        if (code === 4403) {
          expect(view()).toBe("ShowConsole");
          expect(store.me?.roles).toEqual(["analyst"]);
          await waitFor(() => store.connected, "reconnected with remaining role");
        }
      }
    } finally {
      gate.release.resolve();
      store.disconnect();
      globalThis.fetch = nativeFetch;
      restore();
      await api.stop(true);
    }
  });

  test("SYNC-REVEAL / SD-247 & SD-470: unreveal keeps badge on 403/500, drops on 200/404, ignores stale GET, and late 401 from replaced token does not set authNeeded", async () => {
    let deleteStatus = 500;
    let getRevealCalls = 0;
    let getRevealFail = false;
    const staleGetStarted = Promise.withResolvers<void>();
    const releaseStaleGet = Promise.withResolvers<void>();
    const oldTokenReqStarted = Promise.withResolvers<void>();
    const releaseOldToken401 = Promise.withResolvers<void>();

    const grant: RevealGrant = { memberId: "m1", reason: "safety check", at: NOW, until: Date.now() + 600_000 };

    const api = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/me") {
          return Response.json({ id: "staff-1", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token", apps: ["slop", "peon"] });
        }
        if (url.pathname === "/api/mode") return Response.json({ mode: "real" });
        if (url.pathname === "/api/state") {
          return Response.json({
            env: { mode: "real", app: url.searchParams.get("app") ?? "slop", capabilities: { readOnly: false, staffActions: true } },
            clock: { now: NOW, start: NOW, day: 1, playing: false, speed: 0, waitingForPlayer: false },
            version: 1, members: [], opportunities: [], edges: [], feed: [], engineRuns: [],
          });
        }
        if (url.pathname === "/api/reveal" && req.method === "GET") {
          getRevealCalls++;
          if (getRevealCalls === 1) {
            staleGetStarted.resolve();
            await releaseStaleGet.promise;
            return Response.json([grant]);
          }
          if (getRevealFail) return Response.json({ error: "db down" }, { status: 503 });
          return Response.json([grant]);
        }
        if (url.pathname === "/api/reveal" && req.method === "POST") {
          return Response.json({ ok: true, ...grant });
        }
        if (url.pathname === "/api/reveal" && req.method === "DELETE") {
          return Response.json({ ok: deleteStatus === 200, ...(deleteStatus >= 400 ? { error: `err_${deleteStatus}` } : {}) }, { status: deleteStatus });
        }
        if (url.pathname === "/api/slow-old-token") {
          oldTokenReqStarted.resolve();
          await releaseOldToken401.promise;
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (url.pathname === "/api/current-token-401") {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return Response.json({ ok: true });
      },
    });

    const window = new Window({ url: api.url.href });
    const nativeFetch = globalThis.fetch;
    const restoreDom = installDom(window, {
      window, document: window.document, navigator: window.navigator,
      location: window.location, history: window.history, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;

    try {
      const isolatedStorePath = "../web/store.ts?tracked-defects-store";
      const { store } = await import(/* @vite-ignore */ isolatedStorePath) as typeof import("../web/store.ts");
      store.reveals = [grant];

      // 1. unreveal keeps badge on 500 and 403 (SYNC-REVEAL / SD-247)
      deleteStatus = 500;
      expect(await store.unreveal("m1")).toBe(false);
      expect(store.revealFor("m1")).toBeDefined();

      deleteStatus = 403;
      expect(await store.unreveal("m1")).toBe(false);
      expect(store.revealFor("m1")).toBeDefined();

      // 2. Stale GET /api/reveal started before unreveal cannot resurrect the badge after 404/200
      const staleGet = store.loadReveals();
      await staleGetStarted.promise;

      deleteStatus = 404;
      expect(await store.unreveal("m1")).toBe(true);
      expect(store.revealFor("m1")).toBeUndefined();

      releaseStaleGet.resolve();
      await staleGet;
      expect(store.revealFor("m1")).toBeUndefined();

      // 3. Re-grant via reveal(), then failed GET /api/reveal keeps existing badge
      expect(await store.reveal("m1", "reviewing report", 10)).toBe(true);
      expect(store.revealFor("m1")).toBeDefined();

      getRevealFail = true;
      await store.loadReveals();
      expect(store.revealFor("m1")).toBeDefined();

      // 4. 200 DELETE removes badge
      deleteStatus = 200;
      expect(await store.unreveal("m1")).toBe(true);
      expect(store.revealFor("m1")).toBeUndefined();

      // 5. SD-470: late 401 from an older token epoch does not set authNeeded
      store.me = { id: "staff-1", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token", apps: ["slop", "peon"] };
      const stale401 = store.fetch("/api/slow-old-token");
      await oldTokenReqStarted.promise;
      store.setToken("fresh-token-123");
      await waitFor(() => !store.loading, "setToken load settled");
      expect(store.authNeeded).toBe(false);

      releaseOldToken401.resolve();
      const staleRes = await stale401;
      expect(staleRes.status).toBe(401);
      expect(store.authNeeded).toBe(false);

      // A 401 from the current token epoch DOES set authNeeded
      const currentRes = await store.fetch("/api/current-token-401");
      expect(currentRes.status).toBe(401);
      expect(store.authNeeded).toBe(true);
      store.disconnect();
    } finally {
      releaseStaleGet.resolve();
      releaseOldToken401.resolve();
      globalThis.fetch = nativeFetch;
      restoreDom();
      await api.stop(true);
    }
  });

  test("SD-068, SD-246, SD-466, SD-070: app switch clears SafetyCases & Config, failed poll preserves note, and hold/clear_minor toasts reflect reach", async () => {
    let failNextSafety = false;
    let holdSafetyForPeon: PromiseWithResolvers<void> | null = null;
    let holdConfigForPeon: PromiseWithResolvers<void> | null = null;
    let nextReach: "app" | "all" = "app";
    const safetyActions: Array<{ app: string; body: Record<string, unknown> }> = [];
    const controlActions: Array<{ app: string; body: Record<string, unknown> }> = [];

    const safetyFor = (app: string): SafetyInfo => ({
      canAct: true,
      canBan: true,
      watch: [],
      hold: [],
      cases: [{
        id: `${app}-case-1`,
        memberId: `${app}-m1`,
        memberName: app === "slop" ? "Slop Alice" : "Peon Bob",
        level: "hold",
        status: "held",
        urgent: true,
        opened: NOW - 10_000,
        dueAt: NOW + 60_000,
        overdue: false,
        events: [],
      }],
      reports: [1, 2].map(i => ({
        id: `${app}-rep-${i}`,
        subjectId: `${app}-m1`,
        reporterId: `${app}-m${i + 1}`,
        kind: "minor" as const,
        status: "open" as const,
        urgent: true,
        at: NOW - 5_000,
        dueAt: NOW + 60_000,
        overdue: false,
        priorReports: 0,
      })),
      minors: { members: [], unknownAge: [], inOpportunities: [] },
    });

    const configFor = (app: string): ConfigInfo => ({
      matchingEnabled: app === "slop",
      canChange: true,
      reviewJudge: null,
      network: {},
      outreach: {},
      history: [],
    });

    const api = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const app = url.searchParams.get("app") ?? "slop";
        if (url.pathname === "/api/safety" && req.method === "GET") {
          if (failNextSafety) {
            failNextSafety = false;
            return Response.json({ error: "transient_500" }, { status: 500 });
          }
          if (app === "peon" && holdSafetyForPeon) await holdSafetyForPeon.promise;
          return Response.json(safetyFor(app));
        }
        if (url.pathname === "/api/safety" && req.method === "POST") {
          const body = await req.json() as Record<string, unknown>;
          safetyActions.push({ app, body });
          return Response.json({ ok: true, reach: nextReach });
        }
        if (url.pathname === "/api/config" && req.method === "GET") {
          if (app === "peon" && holdConfigForPeon) await holdConfigForPeon.promise;
          return Response.json(configFor(app));
        }
        if (url.pathname === "/api/control" && req.method === "POST") {
          const body = await req.json() as Record<string, unknown>;
          controlActions.push({ app, body });
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/held") return Response.json({ ok: true, items: [] });
        if (url.pathname === "/api/audit") return Response.json({ sink: "memory", entries: [] });
        return Response.json({ ok: true });
      },
    });

    const window = new Window({ url: api.url.href });
    const nativeFetch = globalThis.fetch;
    const restoreDom = installDom(window, {
      window, document: window.document, navigator: window.navigator,
      location: window.location, history: window.history, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;

    const rootEl = window.document.createElement("div");
    window.document.body.appendChild(rootEl);
    let root: import("react-dom/client").Root | undefined;
    type TestInput = { value: string; dispatchEvent(ev: unknown): boolean };

    try {
      const { createRoot } = await import("react-dom/client");
      const { store } = await import("../web/store.ts");
      const { Config, SafetyCases } = await import("../web/admin.tsx");

      store.mode = "real";
      store.app = "slop";
      store.me = { id: "staff-1", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token", apps: ["slop", "peon"] };
      store.env = { mode: "real", app: "slop", label: "LOCAL", dataset: "test", capabilities: { readOnly: false, staffActions: true, canStep: false, canIntervene: false, hiddenTruth: false } };
      store.clock = { now: NOW, start: NOW, day: 1, playing: false, speed: 0, waitingForPlayer: false };
      store.network = { kind: "consent", matchingEnabled: true, review: { queued: 0, approved: 0, rejected: 0, expired: 0 }, trust: { watch: 0, hold: 1 }, counters: { abuse: 0 }, gateReasons: {}, requests: { total: 0, fulfilled: 0, probing: 0, waiting: 0, plans: 0 } };
      const counters = { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 };
      store.members = new Map([
        ["slop-m1", { id: "slop-m1", name: "Slop Alice", city: "nyc", joined: true, state: "normal", trust: "hold", minor: false, counters }],
        ["peon-m1", { id: "peon-m1", name: "Peon Bob", city: "nyc", joined: true, state: "normal", trust: "hold", minor: false, counters }],
      ]);

      root = createRoot(rootEl as unknown as Element);

      // --- Part A: SD-466 (failed poll keeps rows & typed note) + SD-070 (reach-aware toast) + SD-068 (app switch clears old rows)
      await act(async () => { root!.render(createElement(SafetyCases)); });
      await waitFor(() => rootEl.textContent?.includes("Slop Alice") === true, "Slop Alice case loaded");

      // Expand report row and type a note
      const reportToggle = [...rootEl.querySelectorAll("button")].find(b => /minor/i.test(b.textContent ?? "") && b.textContent?.includes("Slop Alice"));
      expect(reportToggle).toBeDefined();
      await act(async () => { reportToggle!.click(); });
      const noteInput = rootEl.querySelector('input[aria-label="Decision note"]') as unknown as TestInput | null;
      expect(noteInput).toBeTruthy();
      await act(async () => { setInput(window, noteInput!, "verified single app scope"); });
      expect(noteInput!.value).toBe("verified single app scope");

      // SD-466: Trigger a failed refetch (same app/mode, trust counter bump -> 500)
      failNextSafety = true;
      await act(async () => {
        store.network = { ...store.network!, trust: { watch: 1, hold: 1 } };
        store.notify();
        await sleep(50);
      });
      // Rows remain mounted and typed note is preserved
      expect(rootEl.textContent).toContain("Slop Alice");
      const stillInput = rootEl.querySelector('input[aria-label="Decision note"]') as unknown as TestInput | null;
      expect(stillInput?.value).toBe("verified single app scope");

      // SD-070: Hold with reach="app" -> "Person held on this app"
      nextReach = "app";
      const holdBtn = [...rootEl.querySelectorAll("button")].find(b => b.textContent?.trim() === "Hold");
      expect(holdBtn).toBeDefined();
      await act(async () => { holdBtn!.click(); });
      await waitFor(() => store.ui.toast?.text === "Person held on this app", "hold toast");
      expect(safetyActions.at(-1)?.body.action).toBe("hold");
      expect(rootEl.querySelector('input[aria-label="Decision note"]')).toBeNull();
      expect([...rootEl.querySelectorAll("button")].some(b => b.textContent?.trim() === "Hold")).toBe(false);
      const second = [...rootEl.querySelectorAll("button")].filter(b => /minor/i.test(b.textContent ?? "") && b.textContent?.includes("Slop Alice"))[1]!;
      await act(async () => { second.click(); });

      // SD-070: Clear minor with reach="all" -> "Minor signal cleared on every app"
      nextReach = "all";
      const noteInput2 = rootEl.querySelector('input[aria-label="Decision note"]') as unknown as TestInput | null;
      await act(async () => { setInput(window, noteInput2!, "confirmed adult across apps"); });
      const clearBtn = [...rootEl.querySelectorAll("button")].find(b => /Clear minor signal/i.test(b.textContent ?? ""));
      expect(clearBtn).toBeDefined();
      await act(async () => { clearBtn!.click(); });
      await waitFor(() => store.ui.toast?.text === "Minor signal cleared on every app", "clear_minor toast");
      expect(safetyActions.at(-1)?.body.action).toBe("clear_minor");
      expect(safetyActions[0]?.body.reportId).not.toEqual(safetyActions[1]?.body.reportId);

      // SD-068: Switch app to peon while peon's /api/safety is still in flight -> slop rows clear immediately
      holdSafetyForPeon = Promise.withResolvers<void>();
      await act(async () => {
        store.app = "peon";
        store.notify();
        await sleep(50);
      });
      expect(rootEl.textContent).not.toContain("Slop Alice");
      holdSafetyForPeon.resolve();
      await waitFor(() => rootEl.textContent?.includes("Peon Bob") === true, "Peon Bob case loaded");

      // --- Part B: SD-246 (app switch clears armed matching switch and old config)
      store.app = "slop";
      await act(async () => { root!.render(createElement(Config)); });
      await waitFor(() => [...rootEl.querySelectorAll("button")].some(b => /^Turn off$/i.test((b.textContent ?? "").trim())), "Slop config loaded");

      // Arm the matching switch on slop
      const armBtn = [...rootEl.querySelectorAll("button")].find(b => /^Turn off$/i.test((b.textContent ?? "").trim()));
      expect(armBtn).toBeDefined();
      await act(async () => { armBtn!.click(); });
      expect([...rootEl.querySelectorAll("button")].some(b => /Confirm: turn off/i.test(b.textContent ?? ""))).toBe(true);

      // Switch app to peon while peon's /api/config is still pending -> armed confirm disappears immediately
      holdConfigForPeon = Promise.withResolvers<void>();
      await act(async () => {
        store.app = "peon";
        store.notify();
        await sleep(50);
      });
      expect([...rootEl.querySelectorAll("button")].some(b => /Confirm:/i.test(b.textContent ?? ""))).toBe(false);
      expect(controlActions).toHaveLength(0);
      holdConfigForPeon.resolve();
      await waitFor(() => [...rootEl.querySelectorAll("button")].some(b => /^Turn on$/i.test((b.textContent ?? "").trim())), "Peon config loaded");

      store.disconnect();
    } finally {
      holdSafetyForPeon?.resolve();
      holdConfigForPeon?.resolve();
      if (root) await act(async () => { root!.unmount(); });
      globalThis.fetch = nativeFetch;
      restoreDom();
      await api.stop(true);
    }
  });
});
