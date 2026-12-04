// spec/consolePanels.md, "Story: Use the analysis panels only where my mode and role allow"
// spec/consolePanels.md, "Story: Follow events in the feed and the pipeline"
import { setTimeout as sleep } from "node:timers/promises";
import { act, createElement } from "react";
import { Window } from "happy-dom";
import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import {
  canReceiveViewer,
  initial as initialPanels,
  receiveViewer,
  startLab,
  toggleCompare,
  receiveRuns,
  chooseFeedSegment,
  receiveLab,
  labStartShown,
  panelWritesOffered,
  feedEmptyNote,
  feedShows,
  ladderView,
} from "../../../packages/core/src/generated/consolePanels.ts";
import type { ObsFeedItem, ObsOpportunity } from "../src/types.ts";
import { installDom } from "./dom.ts";

const NOW = Date.UTC(2026, 10, 22, 12, 0, 0);

function makeOpp(id: string, state: ObsOpportunity["state"], source: ObsOpportunity["source"] = "network"): ObsOpportunity {
  return {
    id,
    kind: "intro",
    source,
    generator: "match",
    city: "nyc",
    objective: `Objective ${id}`,
    score: 0.85,
    explanations: {},
    exploration: false,
    participants: ["m1", "m2"],
    alternates: [],
    state,
    status: {},
    enjoyment: {},
    createdAt: NOW - 2 * 3_600_000,
    updatedAt: NOW - 3_600_000,
  };
}

describe("console analysis panels: mode/role gates, feed segments, and pipeline columns", () => {
  test("a new viewer or mode resets panel state and real-only / real modes refuse panel writes", async () => {
    expect(canReceiveViewer(initialPanels, "SimulatedPanels", true)).toBe(false);
    expect(canReceiveViewer(initialPanels, "RealActing", true)).toBe(true);

    // Start in simulated world as admin (holds analyst + simRole), mutate lab/runs/feedSegment, then switch viewer to real mode.
    let state = receiveViewer(initialPanels, "SimulatedPanels", false, true, false, false);
    expect(state.staff).toMatchObject({ mode: "SimulatedPanels", admin: true, analyst: true, simRole: true });
    expect(panelWritesOffered(state.staff)).toBe(true);
    state = receiveLab(state, true, 1, false);
    expect(labStartShown(state)).toBe(true);
    state = startLab(state, 1, 1, 7);
    state = receiveRuns(state, 2);
    state = toggleCompare(state);
    state = chooseFeedSegment(state, "MineEvents");
    expect(state.feedSegment).toBe("MineEvents");
    expect(state.runs.comparing).toBe(true);

    const realViewer = receiveViewer(state, "RealActing", true, false, false, true);
    expect(panelWritesOffered(realViewer.staff)).toBe(false);
    expect(labStartShown(realViewer)).toBe(false);
    expect(realViewer.lab).toEqual(initialPanels.lab);
    expect(realViewer.runs).toEqual(initialPanels.runs);
    expect(realViewer.feedSegment).toBe("AllEvents");
    expect(realViewer.game).toEqual(initialPanels.game);

    // Mount the real <Lab /> component in simulated vs real mode against a controlled API.
    const api = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async req => {
        const u = new URL(req.url);
        if (u.pathname === "/api/lab") return Response.json({ enabled: true, runs: [] });
        return Response.json({ ok: true });
      },
    });
    const window = new Window({ url: api.url.href });
    const nativeFetch = globalThis.fetch;
    const restore = installDom(window, {
      window, document: window.document, navigator: window.navigator,
      location: window.location, history: window.history,
      localStorage: window.localStorage, sessionStorage: window.sessionStorage,
      CustomEvent: window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
    });
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      nativeFetch(typeof input === "string" ? new URL(input, api.url) : input, init)) as typeof fetch;
    const box = window.document.createElement("div");
    window.document.body.append(box);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(box as unknown as HTMLElement);
    const { store } = await import("../web/store.ts");
    const { Lab } = await import("../web/admin.tsx");
    const wait = async (check: () => boolean, label: string) => {
      for (let i = 0; i < 200; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
      throw Error(`timed out waiting for ${label}: ${box.textContent}`);
    };
    const prev = { mode: store.mode, env: store.env, me: store.me };
    try {
      store.mode = "game";
      store.me = { id: "ana", roles: ["analyst"], grants: [{ role: "analyst", app: "*" }], via: "token" } as typeof store.me;
      store.env = { mode: "game", app: "ntwrk", label: "SIM", dataset: "sim", capabilities: { canStep: true, canIntervene: true, hiddenTruth: false, readOnly: false } };
      await act(async () => { root.render(createElement(Lab)); });
      await wait(() => [...box.querySelectorAll("button")].some(b => /Start|Run/i.test(b.textContent ?? "")), "game-mode Lab start button");

      store.mode = "real";
      store.env = { mode: "real", app: "ntwrk", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: false, staffActions: true } };
      await act(async () => { store.notify(); await sleep(30); });
      await wait(() => ![...box.querySelectorAll("button")].some(b => /Start|Run/i.test(b.textContent ?? "")), "real-mode Lab hides start button");
    } finally {
      await act(async () => { root.unmount(); });
      Object.assign(store, prev);
      globalThis.fetch = nativeFetch;
      await api.stop(true);
      await window.happyDOM.close();
      restore();
    }
  });

  test("Feed segments filter events, hide joins at >= 60 events in All, hide Mine in real mode, and Pipeline filters columns and ladder", async () => {
    expect(feedShows("JoinGroup", "AllEvents", false, 59)).toBe(true);
    expect(feedShows("JoinGroup", "AllEvents", false, 60)).toBe(false);
    expect(feedShows("JoinGroup", "PeopleEvents", false, 60)).toBe(true);
    expect(feedEmptyNote(true, true, false)).toBe("PressPlayNote");
    expect(feedEmptyNote(true, false, false)).toBe("NoEventsInRangeNote");
    expect(feedEmptyNote(false, false, true)).toBe("NothingMatchesNote");
    expect(ladderView(false, false)).toBe("NoLadder");
    expect(ladderView(true, true)).toBe("StubLadderNote");
    expect(ladderView(true, false)).toBe("ConsentLadder");

    const window = new Window({ url: "http://127.0.0.1/" });
    const restore = installDom(window, {
      window, document: window.document, navigator: window.navigator,
      location: window.location, history: window.history,
      localStorage: window.localStorage, sessionStorage: window.sessionStorage,
      CustomEvent: window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
    });
    const box = window.document.createElement("div");
    window.document.body.append(box);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(box as unknown as HTMLElement);
    const { store } = await import("../web/store.ts");
    const { Drawer } = await import("../web/drawer.tsx");
    const prev = {
      mode: store.mode, app: store.app, env: store.env, me: store.me,
      feed: store.feed, opps: store.opps, network: store.network, clock: store.clock, ui: store.ui,
    };
    const wait = async (check: () => boolean, label: string) => {
      for (let i = 0; i < 200; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
      throw Error(`timed out waiting for ${label}: ${box.textContent}`);
    };
    const segBtn = (label: string) => [...box.querySelectorAll('[role="radio"]')].find(b => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
    try {
      store.mode = "game";
      store.app = "ntwrk";
      store.me = { id: "staff", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token" } as typeof store.me;
      store.env = { mode: "game", app: "ntwrk", label: "SIM", dataset: "sim", capabilities: { canStep: true, canIntervene: true, hiddenTruth: false, readOnly: false } };
      (store as unknown as { clock: unknown }).clock = { now: NOW, start: NOW - 5 * DAY, day: 5, playing: false, speed: 0, waitingForPlayer: false };
      store.setFilters({ range: "all", borough: "all", members: "all", origin: "all", stateGroup: "all" });

      // 60+ items: 57 joins + 1 safety + 1 system + 1 player game event -> All hides joins, People shows joins, Mine shows player event.
      const items: ObsFeedItem[] = [];
      for (let i = 1; i <= 57; i++) {
        items.push({ seq: i, t: NOW - (70 - i) * 1000, kind: "join", text: `JoinEvent ${i}` });
      }
      items.push({ seq: 58, t: NOW - 3000, kind: "trust", text: "SafetyCaseEvent" });
      items.push({ seq: 59, t: NOW - 2000, kind: "engine", text: "SystemEngineEvent" });
      items.push({ seq: 60, t: NOW - 1000, kind: "game", text: "PlayerMissionEvent" });
      store.feed = items;
      store.setUI({ drawer: "feed", drawerOpen: true, focus: null });

      await act(async () => { root.render(createElement(Drawer)); });
      await wait(() => !!segBtn("Mine"), "Mine segment in simulated world");
      expect(box.textContent).toContain("SafetyCaseEvent");
      expect(box.textContent).toContain("SystemEngineEvent");
      expect(box.textContent).not.toContain("JoinEvent 57"); // hidden in All when feedSize >= 60

      await act(async () => { segBtn("People")!.click(); });
      await wait(() => (box.textContent ?? "").includes("JoinEvent 57"), "People segment shows joins");
      expect(box.textContent).not.toContain("SafetyCaseEvent");

      await act(async () => { segBtn("Safety")!.click(); });
      await wait(() => (box.textContent ?? "").includes("SafetyCaseEvent") && !(box.textContent ?? "").includes("JoinEvent 57"), "Safety segment");

      await act(async () => { segBtn("Mine")!.click(); });
      await wait(() => (box.textContent ?? "").includes("PlayerMissionEvent") && !(box.textContent ?? "").includes("SafetyCaseEvent"), "Mine segment");

      // Switch to real mode -> Mine segment disappears, empty real feed shows NoEventsInRangeNote, then real feed falls back to All.
      await act(async () => {
        store.mode = "real";
        store.env = { mode: "real", app: "ntwrk", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: true } };
        store.notify();
      });
      await wait(() => !segBtn("Mine") && (box.textContent ?? "").includes("No events in range."), "Mine hidden and empty real feed note shown");
      await act(async () => {
        store.feed = items;
        store.notify();
      });
      await wait(() => (box.textContent ?? "").includes("SafetyCaseEvent") && !(box.textContent ?? "").includes("JoinEvent 57"), "fallback to All in real mode");

      // Pipeline columns respect stateGroup filter and show consent ladder vs stub note.
      store.opps = new Map([
        ["o-rev", makeOpp("o-rev", "IN_REVIEW")],
        ["o-open", makeOpp("o-open", "INVITING")],
        ["o-met", makeOpp("o-met", "COMPLETED")],
        ["o-closed", makeOpp("o-closed", "SKIPPED")],
      ]);
      store.network = {
        kind: "consent",
        matchingEnabled: true,
        gateReasons: {},
        trust: { watch: 0, hold: 0 },
        review: { queued: 1, approved: 2, rejected: 0, expired: 0 },
        counters: { probesSent: 5, probesAccepted: 3, probesDeclined: 1, revealsSent: 2, bookings: 1, attended: 1 },
        requests: { total: 0, fulfilled: 0, probing: 0, waiting: 0, plans: 0 },
      };
      store.setFilters({ stateGroup: "all" });
      store.setUI({ drawer: "pipeline", drawerOpen: true, focus: null });
      const colNames = () => [...box.querySelectorAll("section[aria-label]")].map(el => el.getAttribute("aria-label")).filter(l => l !== "Drawer");
      await wait(() => colNames().length === 6, "all 6 pipeline columns");
      expect(colNames()).toEqual(["Review", "Checking", "Accepted", "Scheduled", "Met", "Closed"]);
      expect(box.textContent).toMatch(/Probed|Consent/i);

      await act(async () => { store.setFilters({ stateGroup: "review" }); });
      await wait(() => colNames().length === 1 && colNames()[0] === "Review", "review filter keeps only Review column");

      await act(async () => { store.setFilters({ stateGroup: "open" }); });
      await wait(() => colNames().join(",") === "Checking,Accepted,Scheduled", "open filter keeps open columns");

      await act(async () => {
        store.setFilters({ stateGroup: "closed" });
        store.network = { ...store.network!, kind: "stub" } as typeof store.network;
        store.notify();
      });
      await wait(() => colNames().length === 1 && colNames()[0] === "Closed", "closed filter keeps only Closed column");
      expect(box.textContent).toMatch(/stub|no consent/i);
    } finally {
      await act(async () => { root.unmount(); });
      Object.assign(store, prev);
      await window.happyDOM.close();
      restore();
    }
  });
});
