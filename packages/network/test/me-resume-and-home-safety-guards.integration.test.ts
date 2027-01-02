import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const START = Date.UTC(2026, 11, 15, 16, 0, 0);

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  async send(e164: string) {
    const code = String(100000 + this.codes.size * 7919);
    this.codes.set(e164, code);
    return { code };
  }
}

let phoneSeq = 0;
const nextPhone = () => `+1212555${String(8000 + ++phoneSeq).padStart(4, "0")}`;

describe.skipIf(!pgAvailable)("POST /api/me/resume and POST /api/me/home safety, review, and age guards", () => {
  let url: string;
  let sql: SQL;
  const open: NetworkService[] = [];

  beforeAll(async () => {
    url = await migratedDb("me_resume_home_safety");
    sql = new SQL({ url, max: 2 });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled(open.map(s => s.close()));
    await sql?.close();
    if (url) await dropDb(url, { force: false });
  });

  async function boot() {
    const clock = new SimClock(START);
    const otp = new FakeOtp();
    const s = new NetworkService({
      url,
      clock,
      instance: "me_guard",
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_QUIET_PROACTIVE: "0" },
      networks: [{ id: "ntwrk:nyc" }],
      tokens: "admin:adm-tok",
      network: { seed: 1 },
      publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
      adapter: () => new DryRunAdapter(() => {}),
    });
    open.push(s);
    await s.start();
    return { s, clock, otp };
  }

  async function joinAndSignIn(s: NetworkService, otp: FakeOtp, app: AppId, firstName: string) {
    const e164 = nextPhone();
    const invited = await s.accounts.invite(APPS[app], e164);
    if (!invited) throw new Error("Failed to invite");
    const joined = await s.accounts.join(
      APPS[app],
      { e164, personId: invited.personId },
      { firstName, age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS[app].consent.text } },
    );
    if (!joined.ok) throw new Error(`Join failed: ${joined.error}`);
    // Start + verify OTP to obtain real site session cookie
    const startRes = await s.publicFetch(
      new Request("http://localhost:5101/api/auth/otp/start", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:5101" },
        body: JSON.stringify({ phone: e164 }),
      }),
    );
    expect(startRes.status).toBe(200);
    const code = otp.codes.get(e164);
    if (!code) throw new Error("Missing OTP code");
    const verifyRes = await s.publicFetch(
      new Request("http://localhost:5101/api/auth/otp/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:5101" },
        body: JSON.stringify({ phone: e164, code }),
      }),
    );
    expect(verifyRes.status).toBe(200);
    const rawCookie = verifyRes.headers.get("set-cookie") ?? "";
    const cookie = rawCookie.split(";")[0] ?? "";
    if (!cookie) throw new Error("Missing session cookie");

    // Put member in paused participation state so /api/me/resume has work to do
    await sql`update network.members set participation_state = 'paused' where app_id = ${app} and id = ${joined.membership.memberId}`;

    const post = (path: string, body: Record<string, unknown>) =>
      s.publicFetch(
        new Request(`http://localhost:5101${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:5101", cookie },
          body: JSON.stringify(body),
        }),
      );

    return {
      e164,
      personId: joined.membership.personId,
      memberId: joined.membership.memberId,
      post,
    };
  }

  test("blocks POST /api/me/resume and POST /api/me/home under staff safety hold, quarantine, minor signal, carryovers, verify:age:fail, review, restriction, and runtime trust hold", async () => {
    const { s, clock, otp } = await boot();
    const rt = s.runtimeFor("ntwrk")!;

    const scenarios: {
      name: string;
      corrupt: (u: { e164: string; personId: string; memberId: string }) => Promise<void>;
    }[] = [
      {
        name: "staff_safety_hold",
        corrupt: async u => {
          await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
            values (${u.personId}::uuid, 'ntwrk', gen_random_uuid(), ${new Date(clock.now())})`;
        },
      },
      {
        name: "safety_quarantine",
        corrupt: async u => {
          await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, origin_ref, active, created_at)
            values (${u.personId}, 'quarantined', 'ntwrk', ${`q-me-${u.memberId}`}, true, ${clock.now()})`;
        },
      },
      {
        name: "minor_signal_open",
        corrupt: async u => {
          await sql`insert into platform.person_minor_signals (person_id, at)
            values (${u.personId}::uuid, ${new Date(clock.now())})`;
        },
      },
      {
        name: "report_safety_carryover",
        corrupt: async u => {
          await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
            values ('ntwrk', 'ntwrk:nyc', ${`rep-me-${u.memberId}`}, ${u.personId}::uuid)`;
        },
      },
      {
        name: "age_check_carryover",
        corrupt: async u => {
          await sql`insert into platform.age_check_carryovers (person_id, app_id)
            values (${u.personId}::uuid, 'ntwrk')`;
        },
      },
      {
        name: "verify_age_fail",
        corrupt: async u => {
          await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
            values ('ntwrk', ${`${u.memberId}:age-fail`}, ${u.memberId}, 'fact', 'Age verification failed', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'stripe_identity', 1, 'confirmed', ${new Date(clock.now())})`;
        },
      },
      {
        name: "membership_review",
        corrupt: async u => {
          await sql`update platform.memberships set review = 'recycled_number' where app_id = 'ntwrk' and person_id = ${u.personId}::uuid`;
        },
      },
      {
        name: "membership_restricted",
        corrupt: async u => {
          await sql`update platform.memberships set state = 'restricted' where app_id = 'ntwrk' and person_id = ${u.personId}::uuid`;
        },
      },
      {
        name: "runtime_trust_hold",
        corrupt: async u => {
          await rt.unitOfWork(net => {
            net.trust.add(u.memberId, clock.now(), "harassment", 10);
          });
        },
      },
    ];

    for (const sc of scenarios) {
      const u = await joinAndSignIn(s, otp, "ntwrk", "Ari");
      await sc.corrupt(u);

      const resumeRes = await u.post("/api/me/resume", {});
      expect(resumeRes.status, `${sc.name}: /api/me/resume must refuse with 403`).toBe(403);
      const [afterResume] = await sql<{ participation_state: string }[]>`
        select participation_state from network.members where app_id = 'ntwrk' and id = ${u.memberId}`;
      expect(afterResume?.participation_state, `${sc.name}: participation_state must stay paused`).toBe("paused");

      const homeRes = await u.post("/api/me/home", { homeCity: "nyc", neighborhood: "Astoria" });
      expect(homeRes.status, `${sc.name}: /api/me/home must refuse with 403`).toBe(403);
      const [afterHome] = await sql<{ home_area: string | null }[]>`
        select home_area from network.members where app_id = 'ntwrk' and id = ${u.memberId}`;
      expect(afterHome?.home_area, `${sc.name}: home_area must not mutate`).not.toBe("Astoria");
    }

    // Clean adult still succeeds on both endpoints
    const clean = await joinAndSignIn(s, otp, "ntwrk", "Maya");
    expect((await clean.post("/api/me/resume", {})).status).toBe(200);
    const [cleanResume] = await sql<{ participation_state: string }[]>`
      select participation_state from network.members where app_id = 'ntwrk' and id = ${clean.memberId}`;
    expect(cleanResume?.participation_state).toBe("normal");

    expect((await clean.post("/api/me/home", { homeCity: "nyc", neighborhood: "Astoria" })).status).toBe(200);
    const [cleanHome] = await sql<{ home_area: string | null }[]>`
      select home_area from network.members where app_id = 'ntwrk' and id = ${clean.memberId}`;
    expect(cleanHome?.home_area).toBe("Astoria");
  }, 60_000);
});
