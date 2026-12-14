import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import { DAY } from "@thenetwork/core";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import type { ObsFeedItem, ObsMember, ObsOpportunity } from "../src/types.ts";
import { installDom } from "./dom.ts";

vi.mock("../web/map.ts", () => ({
  MapView: class { destroy() {} },
}));

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const counters = () => ({ msgsIn: 1, msgsOut: 1, proactive: 0, proposals: 1, accepted: 1, meetings: 0, enjoymentSum: 0, enjoymentN: 0 });
const makeMember = (id: string, name: string, age: number, minor: boolean): ObsMember => ({
  id, name, city: "nyc", area: "SoHo", state: "normal", joined: true, joinedAt: NOW - 10 * DAY,
  minor, age, counters: counters(),
});

test("cross_app_safety-only viewer clicking Close on PersonView exits cleanly to AllAppsView", async () => {
  const api = await serveHttp({
    hostname: "127.0.0.1", port: 0,
    fetch: async req => {
      const u = new URL(req.url);
      if (u.pathname === "/api/person/11111111-2222-3333-4444-555555555555") {
        return Response.json({
          personId: "11111111-2222-3333-4444-555555555555",
          lowestAge: 28,
          createdAt: NOW - 30 * DAY,
          holds: [],
          blocks: { made: [], received: [] },
          memberships: [{ app: "ntwrk", state: "active", joinedAt: NOW - 30 * DAY, hold: false }],
        });
      }
      if (u.pathname === "/api/apps/health") {
        return Response.json({ mode: "real", apps: [] });
      }
      return Response.json({ ok: true });
    },
  });
  const window = new Window({ url: api.url.href });
  const nativeFetch = globalThis.fetch;
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(box as unknown as HTMLElement);
  const { store } = await import("../web/store.ts");
  const { AppPage } = await import("../web/apps.tsx");
  const { consoleNav } = await import("../web/ui.tsx");
  const { viewFor } = await import("../../../packages/core/src/generated/consoleNavigation.ts");
  const before = { app: store.app, mode: store.mode, me: store.me, env: store.env, page: store.page };
  const wait = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 200; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
    throw new Error(`timed out waiting for ${label}: ${box.textContent}`);
  };
  try {
    store.mode = "real";
    store.app = "ntwrk";
    store.page = { kind: "all" };
    store.me = {
      id: "xapp", roles: ["cross_app_safety"], grants: [{ role: "cross_app_safety", app: "*" }], via: "token",
      apps: [], crossApp: true, appInfo: [
        { id: "ntwrk", name: "The Network", domain: "ntwrk.party", minJoinAge: 13, minMatchAge: 18, reasons: [], slaHours: 4 },
        { id: "friends", name: "friends.help", domain: "friends.help", minJoinAge: 13, minMatchAge: 18, reasons: [], slaHours: 4 },
      ],
    };
    store.env = { mode: "real", app: "ntwrk", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true, staffActions: true } };

    store.openPerson("11111111-2222-3333-4444-555555555555");
    expect(store.page).toEqual({ kind: "person", id: "11111111-2222-3333-4444-555555555555" });
    expect(viewFor(consoleNav(store))).toBe("PersonView");

    await act(async () => { root.render(createElement(AppPage, { view: viewFor(consoleNav(store)) })); });
    await wait(() => (box.textContent ?? "").includes("Lowest age 28"), "person details");

    const closeBtn = [...box.querySelectorAll("button")].find(b => b.textContent?.trim() === "Close");
    expect(closeBtn).toBeTruthy();
    await act(async () => { closeBtn!.click(); await sleep(20); });

    expect(store.page.kind).toBe("all");
    expect(viewFor(consoleNav(store))).toBe("AllAppsView");

    await act(async () => { root.render(createElement(AppPage, { view: viewFor(consoleNav(store)) })); });
    await wait(() => (box.textContent ?? "").includes("Cross-app view"), "AllAppsView with PersonLookup");
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(store, before);
    globalThis.fetch = nativeFetch;
    await api.stop(true);
    await window.happyDOM.close();
    restore();
  }
});

test("TeenIntrosSwitch loads real config for safety-only staff, blocks safety-only Resume, and lets admin Stop and Resume", async () => {
  let serverStopped = true;
  const switchCalls: Array<{ on: boolean; reason?: string }> = [];
  let configFetches = 0;
  const api = await serveHttp({
    hostname: "127.0.0.1", port: 0,
    fetch: async req => {
      const u = new URL(req.url);
      if (u.pathname === "/api/config") {
        configFetches++;
        return Response.json({ matchingEnabled: true, teenIntrosStopped: serverStopped, network: {}, outreach: {}, history: [], canChange: true });
      }
      if (u.pathname === "/api/staff/teen-intros" && req.method === "POST") {
        const body = await req.json() as { on: boolean; reason?: string };
        switchCalls.push(body);
        serverStopped = !body.on;
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
  });
  const window = new Window({ url: api.url.href });
  const nativeFetch = globalThis.fetch;
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(box as unknown as HTMLElement);
  const { store } = await import("../web/store.ts");
  const { TeenIntrosSwitch } = await import("../web/admin.tsx");
  const before = { app: store.app, mode: store.mode, me: store.me, env: store.env, teenIntrosStopped: store.teenIntrosStopped };
  const wait = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 200; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
    throw new Error(`timed out waiting for ${label}: ${box.textContent}`);
  };
  const button = (label: string) => [...box.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  try {
    store.mode = "real";
    store.app = "ntwrk";
    store.teenIntrosStopped = false;
    store.env = { mode: "real", app: "ntwrk", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true, staffActions: true } };

    // 1. safety-only viewer (not analyst, not admin) loads real stopped state and cannot resume
    store.me = { id: "safety1", roles: ["safety"], grants: [{ role: "safety", app: "*" }], via: "token", apps: ["ntwrk"] };
    await act(async () => { root.render(createElement(TeenIntrosSwitch)); });
    await wait(() => (box.textContent ?? "").includes("Stopped (single-player only)"), "safety-only loads stopped config");
    expect(configFetches).toBeGreaterThanOrEqual(1);
    expect(button("Resume teen introductions")).toBeUndefined();
    expect(box.textContent).toContain("Only an admin can resume teen introductions.");

    // 2. admin viewer can resume and stop
    store.me = { id: "admin1", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token", apps: ["ntwrk"] };
    await act(async () => { store.notify(); await sleep(20); });
    await wait(() => !!button("Resume teen introductions"), "admin sees Resume button");
    await act(async () => { button("Resume teen introductions")!.click(); });
    await act(async () => { button("Confirm resume")!.click(); });
    await wait(() => switchCalls.length === 1 && (box.textContent ?? "").includes("Active (friendship lanes)"), "admin resumed");
    expect(switchCalls[0]).toEqual({ on: true });

    // 3. safety-only viewer can stop when active, then cannot resume
    store.me = { id: "safety1", roles: ["safety"], grants: [{ role: "safety", app: "*" }], via: "token", apps: ["ntwrk"] };
    await act(async () => { store.notify(); await sleep(20); });
    await wait(() => !!button("Stop teen introductions"), "safety sees Stop button");
    await act(async () => { button("Stop teen introductions")!.click(); });
    await act(async () => { button("Confirm stop")!.click(); });
    await wait(() => switchCalls.length === 2 && (box.textContent ?? "").includes("Stopped (single-player only)"), "safety stopped");
    expect(switchCalls[1]).toEqual({ on: false });
    expect(button("Resume teen introductions")).toBeUndefined();
    expect(box.textContent).toContain("Only an admin can resume teen introductions.");
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(store, before);
    globalThis.fetch = nativeFetch;
    await api.stop(true);
    await window.happyDOM.close();
    restore();
  }
});

test("approveBlock enforces reviewer role, real-mode teen stop, domain/alternates rules, and ReviewQueue ignores repeat 'a' key", async () => {
  const window = new Window({ url: "http://127.0.0.1/" });
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(box as unknown as HTMLElement);
  const { store } = await import("../web/store.ts");
  const { approveBlock, ReviewQueue } = await import("../web/review.tsx");
  const decideSpy = vi.spyOn(store, "decide").mockResolvedValue({ ok: true });
  const before = {
    app: store.app, mode: store.mode, me: store.me, env: store.env, clock: store.clock,
    members: new Map(store.members), opps: new Map(store.opps), ui: store.ui, teenIntrosStopped: store.teenIntrosStopped,
  };
  const heldTeen: ObsOpportunity = {
    id: "opp-teen-held", kind: "intro", source: "network", generator: "friend_intro", category: "social", domain: "friendship", city: "nyc",
    objective: "Board games at library", score: 0.85, explanations: {}, exploration: false,
    participants: ["t16", "t17"], alternates: [], state: "IN_REVIEW", status: {}, enjoyment: {},
    createdAt: NOW - 3_600_000, updatedAt: NOW - 1_800_000,
    review: { queuedAt: NOW - 3_600_000, deadline: NOW + 7_200_000, exceptionReason: "minor_strict_rubric", judgeVerdict: "flag" },
  };
  try {
    store.mode = "real";
    store.app = "ntwrk";
    store.teenIntrosStopped = false;
    store.me = { id: "rev1", roles: ["reviewer"], grants: [{ role: "reviewer", app: "*" }], via: "token", apps: ["ntwrk"] };
    store.env = { mode: "real", app: "ntwrk", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true, staffActions: true } };
    store.clock = { now: NOW, start: NOW - DAY, day: 1, playing: false, speed: 0, waitingForPlayer: false };
    store.members = new Map([
      ["t16", makeMember("t16", "Sam Teen", 16, true)],
      ["t17", makeMember("t17", "Alex Teen", 17, true)],
      ["a21", makeMember("a21", "Jordan Adult", 21, false)],
    ]);

    // Valid held teen friendship item is approvable
    expect(approveBlock(heldTeen)).toBeUndefined();
    const alternates = ["r1", "r2", "r3", "r4", "r5"];
    for (const id of alternates) store.members.set(id, makeMember(id, id, 18, false));
    const full = { ...heldTeen, alternates: alternates.slice(0, 4) };
    expect(approveBlock(full)).toBeUndefined();
    expect(approveBlock({ ...full, teenChecksPending: true })).toBeDefined();
    expect(approveBlock({ ...heldTeen, alternates })).toBeDefined();
    expect(approveBlock({ ...heldTeen, alternates: ["missing"] })).toBeDefined();
    // Non-held awaiting item is blocked
    expect(approveBlock({ ...heldTeen, review: { queuedAt: NOW, deadline: NOW + 7_200_000 } })).toBe("Waiting for the judge");
    // Real-mode stopped switch blocks teen item
    store.teenIntrosStopped = true;
    expect(approveBlock(heldTeen)).toBe("Teen introductions are stopped");
    store.teenIntrosStopped = false;
    // Non-friendship domain blocks teen item
    expect(approveBlock({ ...heldTeen, domain: "dating", category: undefined })).toContain("friendship");
    // Adult alternate blocks teen item
    expect(approveBlock({ ...heldTeen, alternates: ["a21"] })).toContain("19");
    // Unknown participant blocks teen item
    expect(approveBlock({ ...heldTeen, participants: ["t16", "missing"] })).toContain("unknown age");
    // Non-reviewer is blocked
    store.me = { id: "analyst1", roles: ["analyst"], grants: [{ role: "analyst", app: "*" }], via: "token", apps: ["ntwrk"] };
    expect(approveBlock(heldTeen)).toBe("Reviewer role required");

    // Repeated 'a' keypress does not decide
    store.me = { id: "rev1", roles: ["reviewer"], grants: [{ role: "reviewer", app: "*" }], via: "token", apps: ["ntwrk"] };
    store.opps = new Map([[heldTeen.id, heldTeen]]);
    store.setUI({ focus: null, reviewView: "pending" });
    await act(async () => { root.render(createElement(ReviewQueue)); });
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", repeat: true }));
      await sleep(20);
    });
    expect(decideSpy).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.unmount(); });
    decideSpy.mockRestore();
    Object.assign(store, before);
    await window.happyDOM.close();
    restore();
  }
});

test("SYNC-REVEAL keeps grant on failed DELETE/GET and drops stale GET races; SYNC-ORIGIN keeps safety events; VIEWS-TRAY blocks unknown picks", async () => {
  let deleteStatus = 500;
  let getStatus = 200;
  let releaseStaleGet: (() => void) | undefined;
  let holdFirstGet = true;
  const api = await serveHttp({
    hostname: "127.0.0.1", port: 0,
    fetch: async req => {
      const u = new URL(req.url);
      if (u.pathname === "/api/reveal" && req.method === "GET") {
        if (holdFirstGet) {
          holdFirstGet = false;
          await new Promise<void>(resolve => { releaseStaleGet = resolve; });
          return Response.json([]);
        }
        if (getStatus !== 200) return Response.json({ error: "db down" }, { status: getStatus });
        return Response.json([]);
      }
      if (u.pathname === "/api/reveal" && req.method === "POST") {
        return Response.json({ ok: true, memberId: "m1", reason: "audit check", until: Date.now() + 600_000 });
      }
      if (u.pathname === "/api/reveal" && req.method === "DELETE") {
        return deleteStatus === 200 ? Response.json({ ok: true }) : Response.json({ error: "denied" }, { status: deleteStatus });
      }
      return Response.json({ ok: true });
    },
  });
  const window = new Window({ url: api.url.href });
  const nativeFetch = globalThis.fetch;
  const restore = installDom(window, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
  const { store } = await import("../web/store.ts");
  const { Config, SafetyCases } = await import("../web/admin.tsx");
  const { createRoot } = await import("react-dom/client");
  const box = window.document.createElement("div");
  window.document.body.append(box);
  const root = createRoot(box as unknown as HTMLElement);
  const before = {
    app: store.app, mode: store.mode, me: store.me, env: store.env, reveals: [...store.reveals],
    members: new Map(store.members), opps: new Map(store.opps), feed: [...store.feed], ui: store.ui, selectedCity: store.selectedCity,
  };
  try {
    store.mode = "real";
    store.app = "ntwrk";
    store.reveals = [];
    store.members = new Map([["m1", makeMember("m1", "Maya Rao", 28, false)]]);

    // SYNC-REVEAL: stale GET started before POST must not wipe the new reveal
    const staleGet = store.loadReveals();
    await sleep(20);
    expect(await store.reveal("m1", "audit check", 10)).toBe(true);
    expect(store.revealFor("m1")).toBeTruthy();
    releaseStaleGet?.();
    await staleGet;
    expect(store.revealFor("m1")).toBeTruthy();

    // Failed GET must not clear existing reveals
    getStatus = 500;
    await store.loadReveals();
    expect(store.revealFor("m1")).toBeTruthy();

    // Failed DELETE must not remove reveal
    deleteStatus = 500;
    expect(await store.unreveal("m1")).toBe(false);
    expect(store.revealFor("m1")).toBeTruthy();

    // Successful DELETE removes reveal
    deleteStatus = 200;
    expect(await store.unreveal("m1")).toBe(true);
    expect(store.revealFor("m1")).toBeUndefined();

    // SYNC-ORIGIN: Safety tab uses matchFeed(x, { origin: true }) so dimmed origin filter never hides safety events
    const safetyEvent: ObsFeedItem = { seq: 1, t: NOW, kind: "block", text: "Member blocked", members: ["m1"] };
    store.setUI({ filters: { ...store.ui.filters, range: "all", origin: "request" } });
    expect(store.matchFeed(safetyEvent)).toBe(false);
    expect(store.matchFeed(safetyEvent, { origin: true })).toBe(true);

    // Config heading reflects selectedCity (never hardcoded NYC)
    const cfgSpy = vi.spyOn(store, "config").mockResolvedValue({
      status: 200,
      data: { matchingEnabled: true, reviewJudge: null, network: {}, outreach: {}, history: [], canChange: true },
    });
    const citiesSpy = vi.spyOn(store, "staffCities").mockResolvedValue({ status: 200, data: { ok: true, cities: [] } });
    store.me = { id: "admin1", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token", apps: ["ntwrk"] };
    store.env = { mode: "real", app: "ntwrk", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true, staffActions: false } };
    store.selectedCity = "sf";
    await act(async () => { root.render(createElement(Config)); await sleep(40); });
    expect(box.textContent).toContain("Proactive matching · SF");
    expect(box.textContent).not.toContain("Proactive matching · NYC");

    store.setCity("all");
    await act(async () => { await sleep(60); });
    expect(box.textContent).toContain("Proactive matching · All cities");
    cfgSpy.mockRestore();
    citiesSpy.mockRestore();

    // SafetyCases Minor safety copy reflects launch teen-friendship policy (no stale "never matched")
    const safetySpy = vi.spyOn(store, "safety").mockResolvedValue({
      status: 200,
      data: { cases: [], watch: [], hold: [], minors: { members: [], unknownAge: [], inOpportunities: [] }, canAct: false },
    });
    const heldSpy = vi.spyOn(store, "held").mockResolvedValue({ status: 200, data: { ok: true, items: [] } });
    await act(async () => { root.render(createElement(SafetyCases)); await sleep(40); });
    expect(box.textContent).toContain("13–17 friendship intros on friends.help and ntwrk Friend lane only");
    expect(box.textContent).not.toContain("never matched");
    expect(box.textContent).not.toContain("None in any open multi-person opportunity.");
    safetySpy.mockRestore();
    heldSpy.mockRestore();

    // VIEWS-TRAY: unknown participant in picks disables Propose button (fail-closed)
    const { Tray } = await import("../web/main.tsx");
    store.mode = "game";
    store.me = { id: "rev1", roles: ["reviewer"], grants: [{ role: "reviewer", app: "*" }], via: "token", apps: ["ntwrk"] };
    store.env = { mode: "game", app: "ntwrk", label: "SIM", dataset: "sim", capabilities: { canStep: true, canIntervene: true, hiddenTruth: false, readOnly: false, staffActions: true } };
    store.game = {
      sparksLeft: 5, over: false, controlled: [], prompts: [], scores: [],
    } as unknown as typeof store.game;
    store.members = new Map([
      ["m1", makeMember("m1", "Maya Rao", 28, false)],
      ["m2", makeMember("m2", "Jon Park", 30, false)],
    ]);
    store.setUI({ picks: ["m1", "unknown-id"] });
    await act(async () => { root.render(createElement(Tray)); await sleep(20); });
    const proposeWithUnknown = [...box.querySelectorAll("button")].find(b => (b.textContent ?? "").startsWith("Propose "));
    expect(proposeWithUnknown).toBeTruthy();
    expect(proposeWithUnknown!.disabled).toBe(true);

    store.setUI({ picks: ["m1", "m2"] });
    await act(async () => { await sleep(60); });
    const proposeKnownAdults = [...box.querySelectorAll("button")].find(b => (b.textContent ?? "").startsWith("Propose "));
    expect(proposeKnownAdults).toBeTruthy();
    expect(proposeKnownAdults!.disabled).toBe(false);
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(store, before);
    globalThis.fetch = nativeFetch;
    await api.stop(true);
    await window.happyDOM.close();
    restore();
  }
});
