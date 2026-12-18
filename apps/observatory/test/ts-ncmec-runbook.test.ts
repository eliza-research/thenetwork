// spec/staffPermissions.md, "Story: Work within my assigned staff role"
// spec/memberAge.md, "Story: Protect minors on the platform"
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);
const long = (t: string) => t.padEnd(32, "-0123456789abcdef");
const TOK = {
  admin: long("adm-ncmec"),
  safety: long("saf-ncmec"),
  reviewer: long("rev-ncmec"),
  analyst: long("ana-ncmec"),
};

describe("Observatory NCMEC CyberTipline (18 U.S.C. § 2258A) & ageConflict Quarantine Runbook (Issue #1684)", () => {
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
    dir = await mkdtemp(join(tmpdir(), "obs-ncmec-"));
    clock = new SimClock(START_MS);
    obs = await createServer({
      port: 0,
      development: false,
      clock,
      tokens: `admin:${TOK.admin},safety:${TOK.safety},reviewer:${TOK.reviewer},analyst:${TOK.analyst}`,
      audit: { dir: join(dir, "audit") },
      lab: { dir: join(dir, "lab") },
      game: { seed: 1, judge: "hold-every-item", pushMs: 3_600_000, tickMs: 3_600_000 },
    });
    base = obs.url;
  }, 120_000);

  afterAll(async () => {
    await obs?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test("enforces safety/admin role authorization on NCMEC and ageConflict routes (401/403)", async () => {
    expect((await fetch(`${base}/api/safety/ts-incidents`)).status).toBe(401);
    expect((await reqAs(TOK.analyst, "/api/safety/ts-incidents")).status).toBe(403);
    expect((await reqAs(TOK.reviewer, "/api/safety/ts-incidents")).status).toBe(403);

    expect(
      (
        await reqAs(TOK.analyst, "/api/safety/age-conflict", {
          method: "POST",
          body: JSON.stringify({
            memberId: "m1",
            officerName: "Jane Doe",
            reason: "Conflicting DOB across apps",
          }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await reqAs(TOK.reviewer, "/api/safety/ncmec", {
          method: "POST",
          body: JSON.stringify({
            memberId: "m1",
            severity: "grooming_solicitation",
            evidenceSummary: "Obfuscated off-platform solicitation",
            officerName: "Jane Doe",
            reason: "Mandatory NCMEC filing",
          }),
        })
      ).status,
    ).toBe(403);
  });

  test("quarantines ageConflict with teenReady=false, HeldForStaff, optional teenStop, and named T&S Officer audit log", async () => {
    // Missing officerName or short reason -> 400
    const bad = await reqAs(TOK.safety, "/api/safety/age-conflict?app=friendship", {
      method: "POST",
      body: JSON.stringify({ memberId: "mem_pivot_1", officerName: "", reason: "bad" }),
    });
    expect(bad.status).toBe(400);

    const okRes = await reqAs(TOK.safety, "/api/safety/age-conflict?app=friendship", {
      method: "POST",
      body: JSON.stringify({
        memberId: "mem_pivot_1",
        personId: "person_pivot_1",
        conflictSignals: ["cross_app_love_date_minor_conflict", "multi_account_dob_probing_velocity"],
        triggerTeenStop: true,
        officerName: "Alex Rivera (T&S Officer)",
        reason: "18yo slop.date account attempted pivot into 16yo friends.help teen group",
      }),
    });
    expect(okRes.status).toBe(201);
    const body = (await okRes.json()) as {
      ok: boolean;
      incident: {
        ageConflict: boolean;
        teenReady: boolean;
        status: string;
        teenStopTriggered: boolean;
        officerName: string;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.incident.ageConflict).toBe(true);
    expect(body.incident.teenReady).toBe(false);
    expect(body.incident.status).toBe("HeldForStaff");
    expect(body.incident.teenStopTriggered).toBe(true);
    expect(body.incident.officerName).toBe("Alex Rivera (T&S Officer)");

    const auditRows = await obs.audit.list({
      actions: ["safety_age_conflict_quarantine"],
      apps: ["friendship"],
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows[0]).toMatchObject({
      action: "safety_age_conflict_quarantine",
      targetId: "mem_pivot_1",
      ok: true,
      detail: expect.objectContaining({
        officerName: "Alex Rivera (T&S Officer)",
        teenReady: false,
        status: "HeldForStaff",
        triggerTeenStop: true,
      }),
    });
  });

  test("escalates NCMEC CyberTipline (18 U.S.C. § 2258A) with 90-day preservation hold, hashed evidence, and fail-closed audit", async () => {
    const rawEvidence = "CONFIDENTIAL_RAW_EVIDENCE_PAYLOAD_NEVER_LOG_VERBATIM";
    const res = await reqAs(TOK.safety, "/api/safety/ncmec?app=friendship", {
      method: "POST",
      body: JSON.stringify({
        memberId: "mem_groom_9",
        personId: "person_groom_9",
        severity: "grooming_solicitation",
        evidenceSummary: rawEvidence,
        triggerTeenStop: true,
        officerName: "Alex Rivera (T&S Officer)",
        reason: "Confirmed grooming attempt with obfuscated off-platform relay smuggling",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      ok: boolean;
      incident: {
        statute: string;
        ncmecReportRef: string;
        preservationHoldDays: number;
        accountSuspended: boolean;
        teenReadyForcedFalse: boolean;
        evidenceDigestSha256: string;
        officerName: string;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.incident.statute).toBe("18 U.S.C. § 2258A");
    expect(body.incident.ncmecReportRef).toMatch(/^CT-20261101-[A-F0-9]{10}$/);
    expect(body.incident.preservationHoldDays).toBe(90);
    expect(body.incident.accountSuspended).toBe(true);
    expect(body.incident.teenReadyForcedFalse).toBe(true);
    expect(body.incident.evidenceDigestSha256).toHaveLength(64);

    // Audit log carries statute, report ref, officerName, and SHA-256 digest — never raw evidence text.
    const auditRows = await obs.audit.list({
      actions: ["safety_ncmec_escalation"],
      apps: ["friendship"],
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(auditRows)).not.toContain(rawEvidence);
    expect(auditRows[0]).toMatchObject({
      action: "safety_ncmec_escalation",
      targetId: "mem_groom_9",
      detail: expect.objectContaining({
        statute: "18 U.S.C. § 2258A",
        preservationHoldDays: 90,
        officerName: "Alex Rivera (T&S Officer)",
        ncmecReportRef: body.incident.ncmecReportRef,
      }),
    });

    // Listing incidents shows both records and teenStopActive=true.
    const listRes = await reqAs(TOK.safety, "/api/safety/ts-incidents?app=friendship");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      teenStopActive: boolean;
      ageConflicts: unknown[];
      ncmecEscalations: unknown[];
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.teenStopActive).toBe(true);
    expect(listBody.ageConflicts.length).toBeGreaterThanOrEqual(1);
    expect(listBody.ncmecEscalations.length).toBeGreaterThanOrEqual(1);

    // Fail-closed 503 when audit sink is unavailable.
    const origWrite = obs.audit.write;
    obs.audit.write = async () => {
      throw new Error("audit unavailable");
    };
    try {
      const refused = await reqAs(TOK.safety, "/api/safety/age-conflict?app=friendship", {
        method: "POST",
        body: JSON.stringify({
          memberId: "mem_audit_fail",
          officerName: "Alex Rivera",
          reason: "Audit fail-closed check",
        }),
      });
      expect(refused.status).toBe(503);
    } finally {
      obs.audit.write = origWrite;
    }
  });
});
