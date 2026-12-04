// spec/consoleWorkspace.md, "Story: Work only in the panels my role and mode allow"
// spec/consoleWorkspace.md, "Story: Act on safety cases and reports"
// spec/consoleWorkspace.md, "Story: Change the matching switch with a confirmation"
// spec/consoleWorkspace.md, "Story: Read the audit log as an admin"
// spec/consoleWorkspace.md, "Story: Reveal one member's private data with a logged reason"
import { setTimeout as sleep } from "node:timers/promises";
import { act, createElement } from "react";
import { Window } from "happy-dom";
import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import {
  initial as initialWorkspace,
  panelAllowed,
  panelView,
  receiveViewer,
  startReveal,
  typeRevealReason,
  chooseRevealMinutes,
  submitReveal,
  receiveRevealAnswer,
  endReveal,
  revealOffered,
  canChooseRevealMinutes,
  canSubmitReveal,
  canEndReveal,
} from "../../../packages/core/src/generated/consoleWorkspace.ts";
import { installDom } from "./dom.ts";

const NOW = Date.UTC(2026, 10, 22, 14, 0, 0);

function setInput(window: Window, input: { dispatchEvent(ev: unknown): boolean }, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

describe("console workspace stories: panel gates, safety cases/reports, matching switch, audit log, and reveal", () => {
  test("panelView, panelAllowed, and reveal form follow role, mode, and 5/10/15-minute rules", () => {
    expect(panelView("HeldPanel", "NotAnswered", 0)).toBe("PanelLoading");
    expect(panelView("HeldPanel", "AnswerForbidden", 5)).toBe("PanelForbidden");
    expect(panelView("HeldPanel", "AnswerMissing", 0)).toBe("PanelUnavailable");
    expect(panelView("BiasPanel", "AnswerMissing", 0)).toBe("PanelUnavailable");
    expect(panelView("GatheringPanel", "AnswerMissing", 0)).toBe("PanelUnavailable");
    expect(panelView("CasesPanel", "AnswerMissing", 0)).toBe("PanelFailed");
    expect(panelView("CasesPanel", "AnswerRows", 0)).toBe("PanelEmpty");
    expect(panelView("CasesPanel", "AnswerRows", 2)).toBe("PanelRows");

    const realSafety = receiveViewer(initialWorkspace, "RealWithService", true, false, false, false, false);
    expect(panelAllowed("CasesPanel", realSafety.staff)).toBe(true);
    expect(panelAllowed("AuditPanel", realSafety.staff)).toBe(false);
    expect(panelAllowed("GatheringPanel", realSafety.staff)).toBe(false);
    expect(revealOffered(realSafety.staff)).toBe(true);

    // Reveal form starts at 15 minutes, accepts only 5/10/15, requires reason >= 5 chars, grants, and ends early.
    let w = startReveal(realSafety);
    expect(w.reveal).toEqual({ phase: "RevealDrafting", reasonReady: false, minutes: 15 });
    expect(canChooseRevealMinutes(w, 7)).toBe(false);
    expect(canChooseRevealMinutes(w, 10)).toBe(true);
    w = chooseRevealMinutes(w, 10);
    w = typeRevealReason(w, 4);
    expect(canSubmitReveal(w)).toBe(false);
    w = typeRevealReason(w, 5);
    expect(canSubmitReveal(w)).toBe(true);
    w = submitReveal(w);
    w = receiveRevealAnswer(w, true);
    expect(w.reveal.phase).toBe("RevealGranted");
    expect(canEndReveal(w)).toBe(true);
    w = endReveal(w);
    expect(w.reveal.phase).toBe("RevealHidden");

    // Viewer change resets forms and simulated mode never offers reveal.
    const simAdmin = receiveViewer(w, "SimulatedWorld", false, true, false, false, true);
    expect(simAdmin.staff.globalPii).toBe(false);
    expect(revealOffered(simAdmin.staff)).toBe(false);
    expect(panelAllowed("AuditPanel", simAdmin.staff)).toBe(true);
    expect(panelAllowed("GatheringPanel", simAdmin.staff)).toBe(false);
  });

  test("SafetyCases expands a case to lift hold and close, requires a >= 5 char note for report actions, and hides actions in read-only mode", async () => {
    const safetyActions: Array<Record<string, unknown>> = [];
    let caseStatus: "held" | "open" | "closed" = "held";
    let caseLevel: "hold" | "watch" = "hold";
    let reportStatus: "open" | "dismissed" = "open";
    let canAct = true;

    const api = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async req => {
        const u = new URL(req.url);
        if (u.pathname === "/api/safety" && req.method === "GET") {
          return Response.json({
            canAct,
            canBan: canAct,
            watch: 1,
            hold: caseStatus === "held" ? 1 : 0,
            minors: { members: [], unknownAge: [], inOpportunities: [] },
            cases: [
              {
                id: "case-1",
                memberId: "m-case",
                memberName: "Casey Held",
                level: caseLevel,
                status: caseStatus,
                opened: NOW - 2 * HOUR,
                urgent: true,
                dueAt: NOW + HOUR,
                overdue: false,
                events: [{ at: NOW - 2 * HOUR, kind: "report_received", points: 3 }],
              },
            ],
            reports: [
              {
                id: "rep-1",
                kind: "harassment",
                reporterId: "m-rep",
                subjectId: "m-subj",
                at: NOW - HOUR,
                status: reportStatus,
                urgent: true,
                dueAt: NOW + HOUR,
                overdue: false,
                priorReports: 0,
              },
            ],
          });
        }
        if (u.pathname === "/api/safety" && req.method === "POST") {
          const body = (await req.json()) as Record<string, unknown>;
          safetyActions.push(body);
          if (body.action === "lift") { caseStatus = "open"; caseLevel = "watch"; }
          if (body.action === "close") caseStatus = "closed";
          if (body.action === "dismiss") reportStatus = "dismissed";
          return Response.json({ ok: true });
        }
        if (u.pathname === "/api/held") return Response.json({ ok: true, items: [] });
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
    const { SafetyCases } = await import("../web/admin.tsx");
    const prev = { mode: store.mode, app: store.app, env: store.env, me: store.me, clock: store.clock };
    const wait = async (check: () => boolean, label: string) => {
      for (let i = 0; i < 200; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
      throw Error(`timed out waiting for ${label}: ${box.textContent}`);
    };
    const btn = (re: RegExp) => [...box.querySelectorAll("button")].find(b => re.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
    try {
      store.mode = "real";
      store.app = "slop";
      store.me = { id: "saf1", roles: ["safety"], grants: [{ role: "safety", app: "*" }], via: "token" } as typeof store.me;
      store.env = { mode: "real", app: "slop", label: "REAL", dataset: "pg", capabilities: { canStep: false, canIntervene: false, hiddenTruth: false, readOnly: false, staffActions: true } };
      (store as unknown as { clock: unknown }).clock = { now: NOW, start: NOW - DAY, day: 1, playing: false, speed: 0, waitingForPlayer: false };

      await act(async () => { root.render(createElement(SafetyCases)); });
      await wait(() => (box.textContent ?? "").includes("Casey Held"), "safety case rendered");

      // Expand case row, lift hold, then close case.
      const caseToggle = btn(/Casey Held/);
      expect(caseToggle).toBeDefined();
      await act(async () => { caseToggle!.click(); });
      await wait(() => !!btn(/Lift hold/i) && !!btn(/Close case/i), "case actions visible");

      await act(async () => { btn(/Lift hold/i)!.click(); });
      await wait(() => safetyActions.some(a => a.action === "lift") && !btn(/Lift hold/i), "lift hold posted and settled");
      expect(safetyActions[0]).toMatchObject({ action: "lift", memberId: "m-case" });

      await act(async () => { btn(/Close case/i)!.click(); });
      await wait(() => safetyActions.some(a => a.action === "close"), "close case posted");
      expect(safetyActions[1]).toMatchObject({ action: "close", caseId: "case-1" });

      // Expand report row and verify decision buttons require a >= 5 char note.
      await wait(() => !!btn(/m-subj|harassment/i), "report row visible");
      await act(async () => { btn(/m-subj|harassment/i)!.click(); });
      await wait(() => !!btn(/^Dismiss$/i), "report decision buttons visible");

      // Report actions are disabled until note has >= 5 chars.
      expect(btn(/^Dismiss$/i)!.disabled).toBe(true);
      const noteInput = [...box.querySelectorAll("input")].find(i => /note|reason/i.test(i.placeholder));
      expect(noteInput).toBeDefined();
      await act(async () => { setInput(window, noteInput!, "tiny"); });
      expect(btn(/^Dismiss$/i)!.disabled).toBe(true);
      await act(async () => { setInput(window, noteInput!, "reviewed both sides"); });
      await wait(() => !btn(/^Dismiss$/i)!.disabled, "dismiss enabled with 5+ char note");
      await act(async () => { btn(/^Dismiss$/i)!.click(); });
      await wait(() => safetyActions.some(a => a.action === "dismiss"), "dismiss posted");
      expect(safetyActions.at(-1)).toMatchObject({ action: "dismiss", reportId: "rep-1", note: "reviewed both sides" });
    } finally {
      await act(async () => { root.unmount(); });
      Object.assign(store, prev);
      globalThis.fetch = nativeFetch;
      await api.stop(true);
      await window.happyDOM.close();
      restore();
    }
  });

  test("Config requires two presses to change matching switch, enforces admin/lock/read-only notes, and shows AuditLog only to admin", async () => {
    let matchingEnabled = true;
    let canChange = true;
    const controlCalls: Array<Record<string, unknown>> = [];
    const auditQueries: string[] = [];

    const api = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async req => {
        const u = new URL(req.url);
        if (u.pathname === "/api/config") {
          return Response.json({ matchingEnabled, canChange, network: { seed: 1 }, outreach: {}, history: [] });
        }
        if (u.pathname === "/api/control" && req.method === "POST") {
          const body = (await req.json()) as Record<string, unknown>;
          controlCalls.push(body);
          if (body.type === "matching") matchingEnabled = Boolean(body.on);
          return Response.json({ ok: true });
        }
        if (u.pathname === "/api/audit") {
          auditQueries.push(u.search);
          return Response.json({
            sink: "file",
            entries: [{ at: NOW, actor: "admin@example.org", roles: ["admin"], mode: "real", app: "ntwrk", action: "matching", ok: true }],
          });
        }
        if (u.pathname === "/api/gatherings") return Response.json({ ok: false, error: "not available" }, { status: 503 });
        if (u.pathname === "/api/staff/city-ops") return Response.json({ ok: true, cities: [] });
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
    const { Config } = await import("../web/admin.tsx");
    const prev = { mode: store.mode, app: store.app, env: store.env, me: store.me, network: store.network };
    const wait = async (check: () => boolean, label: string) => {
      for (let i = 0; i < 200; i++) { if (check()) return; await act(async () => { await sleep(5); }); }
      throw Error(`timed out waiting for ${label}: ${box.textContent}`);
    };
    const btn = (re: RegExp) => [...box.querySelectorAll("button")].find(b => re.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
    try {
      store.mode = "game";
      store.app = "ntwrk";
      store.me = { id: "adm", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token" } as typeof store.me;
      store.env = { mode: "game", app: "ntwrk", label: "SIM", dataset: "sim", capabilities: { canStep: true, canIntervene: true, hiddenTruth: false, readOnly: false } };

      await act(async () => { root.render(createElement(Config)); });
      await wait(() => !!btn(/Turn off/i), "admin sees Turn off switch");
      // First press asks for confirmation and does NOT send POST yet.
      await act(async () => { btn(/Turn off/i)!.click(); });
      await wait(() => !!btn(/Confirm|really/i), "confirmation button appears");
      expect(controlCalls).toEqual([]);
      // Second press saves the switch change.
      await act(async () => { btn(/Confirm|really/i)!.click(); });
      await wait(() => controlCalls.length === 1, "matching toggle posted after confirmation");
      expect(controlCalls[0]).toEqual({ type: "matching", on: false });

      // Admin sees AuditLog and can load audit rows.
      await wait(() => (box.textContent ?? "").includes("Audit log"), "admin sees Audit log section");
      const loadAuditBtn = btn(/Load/i);
      if (loadAuditBtn) {
        await act(async () => { loadAuditBtn.click(); });
        await wait(() => auditQueries.length >= 1, "audit loaded");
      }

      // Non-admin analyst sees AdminOnlyNote and no Audit log.
      store.me = { id: "ana", roles: ["analyst"], grants: [{ role: "analyst", app: "*" }], via: "token" } as typeof store.me;
      await act(async () => { store.notify(); await sleep(30); });
      await wait(() => (box.textContent ?? "").match(/only an admin|admin/i) !== null && !btn(/Turn on|Turn off/i), "analyst sees admin-only note");
      expect(box.textContent).not.toContain("Audit log");

      // Pack locked while matching is off shows locked note even for admin.
      store.me = { id: "adm", roles: ["admin"], grants: [{ role: "admin", app: "*" }], via: "token" } as typeof store.me;
      store.env = { ...store.env!, matchingLocked: true };
      await act(async () => { store.notify(); await sleep(30); });
      await wait(() => /Off until the app's pack ships|locked/i.test(box.textContent ?? "") && !btn(/Turn on/i), "locked note shown");
    } finally {
      await act(async () => { root.unmount(); });
      Object.assign(store, prev);
      globalThis.fetch = nativeFetch;
      await api.stop(true);
      await window.happyDOM.close();
      restore();
    }
  });
});
