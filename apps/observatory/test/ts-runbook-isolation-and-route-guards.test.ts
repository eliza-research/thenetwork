import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";
import { TsIncidentRunbook } from "../src/ts-runbook.ts";

const START_MS = Date.UTC(2026, 10, 5, 15, 0, 0);
const long = (t: string) => t.padEnd(32, "-0123456789abcdef");
const TOK = {
  admin: long("adm-iso"),
  safetyLove: long("saf-love-iso"),
  safetyFriendship: long("saf-friend-iso"),
};

describe("Observatory T&S runbook app/mode isolation, ID collision, modeRevision, and audit limit guards", () => {
  let dir: string;
  let obs: ObservatoryServer;
  let base: string;
  let clock: SimClock;

  const reqAs = (tok: string, path: string, init: RequestInit = {}) =>
    fetch(base + path, {
      ...init,
      headers: {
        authorization: `Bearer ${tok}`,
        "content-type": "application/json",
        ...((init.headers as Record<string, string>) ?? {}),
      },
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "obs-ts-iso-"));
    clock = new SimClock(START_MS);
    obs = await createServer({
      port: 0,
      development: false,
      mode: "real",
      clock,
      tokens: `admin@*:${TOK.admin},safety@love:${TOK.safetyLove},safety@friendship:${TOK.safetyFriendship}`,
      staffRolesUrl: false,
      peopleUrl: false,
      mockServicesUrl: false,
      audit: { dir: join(dir, "audit") },
      lab: { dir: join(dir, "lab") },
      game: { personas: 4, days: 1, network: "stub", scenario: null, mockServicesUrl: "http://127.0.0.1:1" },
      real: { url: undefined, pollMs: 3_600_000, pushMs: 3_600_000, service: false },
    });
    base = obs.url;
  }, 120_000);

  afterAll(async () => {
    await obs?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test("GET /api/safety/ts-incidents strictly isolates incidents and teenStopActive by app", async () => {
    const createLove = await reqAs(TOK.safetyLove, "/api/safety/ncmec?app=love", {
      method: "POST",
      body: JSON.stringify({
        memberId: "love_secret_member",
        personId: "person_love_secret",
        severity: "grooming_solicitation",
        evidenceSummary: "Sensitive love-only incident details",
        triggerTeenStop: true,
        officerName: "Love Safety Officer",
        reason: "Escalating love safety incident",
      }),
    });
    expect(createLove.status).toBe(201);

    const createLoveConflict = await reqAs(TOK.safetyLove, "/api/safety/age-conflict?app=love", {
      method: "POST",
      body: JSON.stringify({
        memberId: "love_conflict_member",
        conflictSignals: ["dob_mismatch"],
        triggerTeenStop: true,
        officerName: "Love Safety Officer",
        reason: "Age conflict inside love app",
      }),
    });
    expect(createLoveConflict.status).toBe(201);

    // safety@friendship must NOT see love's NCMEC escalations, age conflicts, or teenStopActive
    const friendListRes = await reqAs(TOK.safetyFriendship, "/api/safety/ts-incidents?app=friendship");
    expect(friendListRes.status).toBe(200);
    const friendList = (await friendListRes.json()) as {
      ok: boolean;
      teenStopActive: boolean;
      ageConflicts: Array<{ app: string; memberId: string }>;
      ncmecEscalations: Array<{ app: string; memberId: string }>;
    };
    expect(friendList.ok).toBe(true);
    expect(friendList.teenStopActive).toBe(false);
    expect(friendList.ageConflicts).toEqual([]);
    expect(friendList.ncmecEscalations).toEqual([]);

    // safety@love still sees its own love incidents and teenStopActive=true
    const loveListRes = await reqAs(TOK.safetyLove, "/api/safety/ts-incidents?app=love");
    expect(loveListRes.status).toBe(200);
    const loveList = (await loveListRes.json()) as {
      ok: boolean;
      teenStopActive: boolean;
      ageConflicts: Array<{ app: string; memberId: string }>;
      ncmecEscalations: Array<{ app: string; memberId: string }>;
    };
    expect(loveList.teenStopActive).toBe(true);
    expect(loveList.ncmecEscalations.map(x => x.memberId)).toEqual(["love_secret_member"]);
    expect(loveList.ageConflicts.map(x => x.memberId)).toEqual(["love_conflict_member"]);
  });

  test("concurrent prepareNcmecEscalation calls at the same clock tick never produce colliding incidentIds", () => {
    const rb = new TsIncidentRunbook(new SimClock(START_MS));
    const p1 = rb.prepareNcmecEscalation({
      app: "friendship",
      memberId: "m1",
      severity: "grooming_solicitation",
      evidenceSummary: "Case 1",
      officerName: "Officer One",
      actor: "staff-1",
      reason: "Concurrent filing 1",
    });
    const p2 = rb.prepareNcmecEscalation({
      app: "friendship",
      memberId: "m2",
      severity: "minor_exploitation",
      evidenceSummary: "Case 2",
      officerName: "Officer Two",
      actor: "staff-2",
      reason: "Concurrent filing 2",
    });
    rb.commitNcmecEscalation(p1);
    rb.commitNcmecEscalation(p2);
    expect(p1.incidentId).not.toBe(p2.incidentId);
  });

  test("TsIncidentRunbook isolates game and real modes cleanly", () => {
    const rb = new TsIncidentRunbook(new SimClock(START_MS));
    rb.escalateNcmecCyberTipline({
      app: "love",
      mode: "real",
      memberId: "real_m1",
      severity: "minor_exploitation",
      evidenceSummary: "Real evidence",
      triggerTeenStop: true,
      officerName: "Officer Real",
      actor: "staff-real",
      reason: "Real mode escalation",
    });
    rb.quarantineAgeConflict({
      app: "love",
      mode: "game",
      memberId: "game_m1",
      conflictSignals: ["sim_conflict"],
      triggerTeenStop: false,
      officerName: "Officer Game",
      actor: "staff-game",
      reason: "Simulated age conflict",
    });

    const gameSnap = rb.snapshot({ app: "love", mode: "game" });
    expect(gameSnap.teenStopActive).toBe(false);
    expect(gameSnap.ncmecEscalations).toEqual([]);
    expect(gameSnap.ageConflicts.map(x => x.memberId)).toEqual(["game_m1"]);

    const realSnap = rb.snapshot({ app: "love", mode: "real" });
    expect(realSnap.teenStopActive).toBe(true);
    expect(realSnap.ncmecEscalations.map(x => x.memberId)).toEqual(["real_m1"]);
    expect(realSnap.ageConflicts).toEqual([]);
  });

  test("GET /api/audit clamps negative and zero limit parameters safely", async () => {
    const origList = obs.audit.list.bind(obs.audit);
    let capturedLimit: number | undefined;
    obs.audit.list = async (filter) => {
      capturedLimit = filter?.limit;
      return origList(filter);
    };
    try {
      const negRes = await reqAs(TOK.admin, "/api/audit?app=friendship&limit=-5");
      expect(negRes.status).toBe(200);
      expect(capturedLimit).toBeGreaterThanOrEqual(1);

      const zeroRes = await reqAs(TOK.admin, "/api/audit?app=friendship&limit=0");
      expect(zeroRes.status).toBe(200);
      expect(capturedLimit).toBeGreaterThanOrEqual(1);
    } finally {
      obs.audit.list = origList;
    }
  });

  test("mode flip during in-flight safety audit write keeps audit and runbook in agreement without cross-mode leakage", async () => {
    const origWrite = obs.audit.write.bind(obs.audit);
    let flippedNcmec = false;
    let flippedAgeConflict = false;
    obs.audit.write = async (entry) => {
      await origWrite(entry);
      if (entry.action === "safety_ncmec_escalation" && !flippedNcmec) {
        flippedNcmec = true;
        await obs.setMode("game");
      } else if (entry.action === "safety_age_conflict_quarantine" && !flippedAgeConflict) {
        flippedAgeConflict = true;
        await obs.setMode("game");
      }
    };
    try {
      await obs.setMode("real");
      const ncmecRes = await reqAs(TOK.safetyFriendship, "/api/safety/ncmec?app=friendship", {
        method: "POST",
        body: JSON.stringify({
          memberId: "friend_race_ncmec",
          severity: "minor_exploitation",
          evidenceSummary: "Mode flip during NCMEC audit write",
          triggerTeenStop: true,
          officerName: "Race Safety Officer",
          reason: "Escalation while mode flips",
        }),
      });
      expect(ncmecRes.status).toBe(201);
      expect(obs.mode()).toBe("game");
      const ncmecBody = (await ncmecRes.json()) as {
        ok: boolean;
        incident: { mode: string; memberId: string; ncmecReportRef: string };
      };
      expect(ncmecBody.ok).toBe(true);
      expect(ncmecBody.incident.mode).toBe("real");

      // Current mode is "game": the real-mode incident and teenStop must NOT leak into game snapshot
      const gameSnapRes = await reqAs(TOK.safetyFriendship, "/api/safety/ts-incidents?app=friendship");
      expect(gameSnapRes.status).toBe(200);
      const gameSnap = (await gameSnapRes.json()) as {
        teenStopActive: boolean;
        ncmecEscalations: Array<{ memberId: string }>;
        ageConflicts: Array<{ memberId: string }>;
      };
      expect(gameSnap.teenStopActive).toBe(false);
      expect(gameSnap.ncmecEscalations).toEqual([]);
      expect(gameSnap.ageConflicts).toEqual([]);

      // Switch back to "real" and test age-conflict with an in-flight mode flip as well
      await obs.setMode("real");
      const ageRes = await reqAs(TOK.safetyFriendship, "/api/safety/age-conflict?app=friendship", {
        method: "POST",
        body: JSON.stringify({
          memberId: "friend_race_age_conflict",
          conflictSignals: ["id_mismatch"],
          triggerTeenStop: false,
          officerName: "Race Safety Officer",
          reason: "Age conflict while mode flips",
        }),
      });
      expect(ageRes.status).toBe(201);
      expect(obs.mode()).toBe("game");
      const ageBody = (await ageRes.json()) as {
        ok: boolean;
        incident: { mode: string; memberId: string; status: string };
      };
      expect(ageBody.ok).toBe(true);
      expect(ageBody.incident.mode).toBe("real");
      expect(ageBody.incident.status).toBe("HeldForStaff");

      // Verify game snapshot still has zero leaked incidents
      const gameSnapRes2 = await reqAs(TOK.safetyFriendship, "/api/safety/ts-incidents?app=friendship");
      expect(gameSnapRes2.status).toBe(200);
      const gameSnap2 = (await gameSnapRes2.json()) as {
        teenStopActive: boolean;
        ncmecEscalations: Array<{ memberId: string }>;
        ageConflicts: Array<{ memberId: string }>;
      };
      expect(gameSnap2.teenStopActive).toBe(false);
      expect(gameSnap2.ncmecEscalations).toEqual([]);
      expect(gameSnap2.ageConflicts).toEqual([]);

      // Switch back to "real" and verify both committed incidents + matching ok:true audit rows agree
      await obs.setMode("real");
      const realSnapRes = await reqAs(TOK.safetyFriendship, "/api/safety/ts-incidents?app=friendship");
      expect(realSnapRes.status).toBe(200);
      const realSnap = (await realSnapRes.json()) as {
        teenStopActive: boolean;
        ncmecEscalations: Array<{ memberId: string; ncmecReportRef: string }>;
        ageConflicts: Array<{ memberId: string; status: string }>;
      };
      expect(realSnap.teenStopActive).toBe(true);
      expect(realSnap.ncmecEscalations.some(x => x.memberId === "friend_race_ncmec" && x.ncmecReportRef === ncmecBody.incident.ncmecReportRef)).toBe(true);
      expect(realSnap.ageConflicts.some(x => x.memberId === "friend_race_age_conflict" && x.status === "HeldForStaff")).toBe(true);

      const auditRows = await obs.audit.list({ apps: ["friendship"], limit: 100 });
      expect(auditRows.some(r =>
        r.action === "safety_ncmec_escalation"
        && r.ok === true
        && r.mode === "real"
        && r.targetId === "friend_race_ncmec"
        && r.detail?.ncmecReportRef === ncmecBody.incident.ncmecReportRef
      )).toBe(true);
      expect(auditRows.some(r =>
        r.action === "safety_age_conflict_quarantine"
        && r.ok === true
        && r.mode === "real"
        && r.targetId === "friend_race_age_conflict"
      )).toBe(true);
    } finally {
      obs.audit.write = origWrite;
      await obs.setMode("real");
    }
  });
});
