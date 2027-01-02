import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import type { WorkEmailDispatchRequest, WorkEmailTransport } from "../service/work-comms.ts";

const T = 120_000;
const T0 = Date.UTC(2026, 9, 10, 16);

describe.skipIf(!pgAvailable)("Employer email verification safety, review, STOP, DB recheck, and pre-action audit (Postgres)", () => {
  let url: string;
  let sql: SQL;

  beforeAll(async () => {
    url = await migratedDb("employer_verify_safety_audit");
    sql = new SQL({ url, max: 4 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("blocks review, safety quarantine, open minor signal, STOP, and suppression on both public API and staff DB paths, and audits staff routes pre-action", async () => {
    const clock = new SimClock(T0 + 5 * DAY);
    const sentEmails: WorkEmailDispatchRequest[] = [];
    const transport: WorkEmailTransport = {
      async send(req) {
        sentEmails.push(req);
        return { ok: true, id: `em_${sentEmails.length}`, sentAt: clock.now() };
      },
    };
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "career:nyc", matchingEnabled: false }],
      tokens: "admin@career:tok-career-adm",
      workEmailTransport: transport,
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    const careerHost = "peon.biz";
    const api = (path: string, body: object, cookie?: string) =>
      svc.publicFetch(new Request(`http://${careerHost}${path}`, {
        method: "POST",
        headers: {
          host: careerHost,
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }));
    const staffPost = (path: string, body: object) =>
      svc.fetch(new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          authorization: "Bearer tok-career-adm",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }));
    const signInAndJoin = async (phone: string, firstName: string) => {
      expect((await api("/api/auth/otp/start", { phone })).status).toBe(200);
      const ver = await api("/api/auth/otp/verify", { phone, code: "123456" });
      expect(ver.status).toBe(200);
      const cookie = (ver.headers.get("set-cookie") ?? "").split(";")[0]!;
      const joined = await api("/api/join", {
        firstName,
        age: 33,
        homeCity: "nyc",
        consent: { sms: true, version: APPS.career.consent.version },
      }, cookie);
      expect(joined.status).toBe(200);
      const personId = (await svc.accounts.personFor(phone))!.id;
      const memberId = (await svc.people.getMembership(personId, "career"))!.memberId;
      return { cookie, personId, memberId, phone };
    };

    try {
      await svc.start();
      const reviewUser = await signInAndJoin("+12125550701", "Riley");
      const quarantineUser = await signInAndJoin("+12125550702", "Quinn");
      const minorSignalUser = await signInAndJoin("+12125550703", "Morgan");
      const stoppedUser = await signInAndJoin("+12125550704", "Sam");
      const staffOkUser = await signInAndJoin("+12125550705", "Alex");

      // 1. Membership under app review cannot start verification via public API or staff API.
      await sql`update platform.memberships set review = 'recycled_number' where person_id = ${reviewUser.personId}::uuid and app_id = 'career'`;
      const reviewApiRes = await api("/api/employer/verify/start", { company: "Acme Corp", email: "riley@acme.com" }, reviewUser.cookie);
      expect(reviewApiRes.status).toBe(403);
      expect((await reviewApiRes.json() as { error: string }).error).toBe("review");

      const reviewStaffRes = await staffPost(`/apps/career/employers/${encodeURIComponent(reviewUser.memberId)}/verify-email/start`, {
        company: "Acme Corp",
        email: "riley@acme.com",
      });
      expect(reviewStaffRes.status).toBe(409);
      expect(await reviewStaffRes.json()).toEqual({ ok: false, error: "review" });
      expect(sentEmails).toHaveLength(0);

      // 2. Quarantined user: even if they already received an OTP before quarantine, confirm MUST be refused on both API and DB paths!
      const qStart = await api("/api/employer/verify/start", { company: "Beta Corp", email: "quinn@beta.com" }, quarantineUser.cookie);
      expect(qStart.status).toBe(200);
      expect(sentEmails).toHaveLength(1);
      const qCode = /\b(\d{6})\b/.exec(sentEmails[0]!.text ?? "")![1]!;

      await svc.accounts.recordSafetyQuarantine(quarantineUser.personId, "urgent_report:harassment", "career", null, clock.now());
      const qConfirmApi = await api("/api/employer/verify/confirm", { email: "quinn@beta.com", code: qCode }, quarantineUser.cookie);
      expect(qConfirmApi.status).toBe(403);
      expect((await qConfirmApi.json() as { error: string }).error).toBe("review");

      const qConfirmStaff = await staffPost(`/apps/career/employers/${encodeURIComponent(quarantineUser.memberId)}/verify-email/confirm`, {
        email: "quinn@beta.com",
        code: qCode,
      });
      expect(qConfirmStaff.status).toBe(409);
      const qConfirmStaffBody = await qConfirmStaff.json() as { ok: boolean; error: string };
      expect(qConfirmStaffBody.ok).toBe(false);
      expect(["review", "not_ready"]).toContain(qConfirmStaffBody.error);

      const snapAfterQuarantine = await loadSnapshot(sql, clock.now(), { app: "career", city: "nyc" });
      const qTags = snapAfterQuarantine.facets.filter(f => f.memberId === quarantineUser.memberId).flatMap(f => f.tags);
      expect(qTags).not.toContain("career:verified");

      // 3. Open minor signal blocks verification with adults_only (403 on public API, 409 on staff API).
      await sql`insert into platform.person_minor_signals (person_id, at) values (${minorSignalUser.personId}::uuid, ${new Date(clock.now())})`;
      const minorApiRes = await api("/api/employer/verify/start", { company: "Gamma Corp", email: "morgan@gamma.com" }, minorSignalUser.cookie);
      expect(minorApiRes.status).toBe(403);
      expect(await minorApiRes.json()).toEqual({ ok: false, error: "adults_only" });

      const minorStaffRes = await staffPost(`/apps/career/employers/${encodeURIComponent(minorSignalUser.memberId)}/verify-email/start`, {
        company: "Gamma Corp",
        email: "morgan@gamma.com",
      });
      expect(minorStaffRes.status).toBe(409);
      expect(await minorStaffRes.json()).toEqual({ ok: false, error: "adults_only" });

      // 4. STOP (opted out) user is rejected on public API (403 stopped) and staff DB recheck (409 not_ready).
      await svc.people.addConsent({
        e164: stoppedUser.phone,
        app: "career",
        line: null,
        state: "opted_out",
        source: "sms_stop",
        wording: null,
        wordingVersion: null,
        namedApp: "career",
        ref: "stop-test",
        at: clock.now() + 1000,
      });
      const stopApiRes = await api("/api/employer/verify/start", { company: "Delta Corp", email: "sam@delta.com" }, stoppedUser.cookie);
      expect(stopApiRes.status).toBe(403);
      expect(await stopApiRes.json()).toEqual({ ok: false, error: "stopped" });

      const stopStaffRes = await staffPost(`/apps/career/employers/${encodeURIComponent(stoppedUser.memberId)}/verify-email/start`, {
        company: "Delta Corp",
        email: "sam@delta.com",
      });
      expect(stopStaffRes.status).toBe(409);
      expect(await stopStaffRes.json()).toEqual({ ok: false, error: "not_ready" });

      // 5. Staff verify-email/start & confirm record pre-action "requested" and post-action "result" audit rows.
      const sStart = await staffPost(`/apps/career/employers/${encodeURIComponent(staffOkUser.memberId)}/verify-email/start`, {
        company: "Epsilon Corp",
        email: "alex@epsilon.com",
      });
      expect(sStart.status).toBe(200);
      expect(sentEmails).toHaveLength(2);
      const sCode = /\b(\d{6})\b/.exec(sentEmails[1]!.text ?? "")![1]!;

      const sConfirm = await staffPost(`/apps/career/employers/${encodeURIComponent(staffOkUser.memberId)}/verify-email/confirm`, {
        email: "alex@epsilon.com",
        code: sCode,
      });
      expect(sConfirm.status).toBe(200);

      const auditRows = await sql<{ action: string; ok: boolean; detail: { phase?: string } }[]>`
        select action, ok, detail from network.staff_audit
        where app_id = 'career' and target_id = ${staffOkUser.memberId}
          and action in ('start_employer_email_verification', 'confirm_employer_email_verification')
        order by id asc`;
      expect(auditRows.map(r => `${r.action}:${r.detail?.phase}:${r.ok}`)).toEqual([
        "start_employer_email_verification:requested:true",
        "start_employer_email_verification:result:true",
        "confirm_employer_email_verification:requested:true",
        "confirm_employer_email_verification:result:true",
      ]);
    } finally {
      await svc.close();
    }
  }, T);
});
