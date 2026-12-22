import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { APPS, type AppId, type AppInfo } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { START } from "./mini.ts";

const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DB = `network_invitation_owner_safety_${process.pid}`;
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${USER}@localhost:${DEV_PG_PORT}/${DB}`;
const HOSTS: Record<AppId, string> = { ntwrk: "localhost:5101", love: "localhost:5102", career: "localhost:5103", friendship: "localhost:5104" };

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  sent = 0;
  async send(e164: string) { this.sent++; const code = String(100000 + this.sent * 7919); this.codes.set(e164, code); return { code }; }
}

async function admin(q: string) {
  const s = new SQL({ url: ADMIN_URL, max: 1 });
  try { await s.unsafe("set lock_timeout = '5s'"); await s.unsafe(q); } finally { await s.close(); }
}

describe.runIf(pgAvailable)("NetworkService.invitationOwner safety, quarantine, minor-signal, and age-check guards", () => {
  let sql: SQL;

  beforeAll(async () => {
    await devPgUp();
    await cloneTestDb(DB);
    sql = new SQL({ url: URL_, max: 4 });
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`);
  }, 60_000);

  test("refuses invitation ownership for quarantined, safety-held, minor-signaled, age-conflicted, and failed-age-check members under network_service FORCE RLS", async () => {
    const clock = new SimClock(START);
    const otp = new FakeOtp();
    const s = new NetworkService({
      url: URL_,
      clock,
      instance: "invite-safety",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc" }],
      tokens: "admin:adm-tok,safety:saf-tok,reviewer:rev-tok",
      webhookSecret: "whsec_invite_safety",
      network: { seed: 1 },
      publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
    });

    try {
      await s.start();
      const phone = "+12125550192";
      let cookie = "";
      const post = async (path: string, body: unknown) => {
        const res = await s.publicFetch(new Request(`http://127.0.0.1:8790${path}`, {
          method: "POST",
          headers: { host: HOSTS.love, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
        }));
        const c = res.headers.get("set-cookie");
        if (c) cookie = c.split(";")[0]!;
        return res;
      };

      clock.advance(31_000);
      expect((await post("/api/auth/otp/start", { phone })).status).toBe(200);
      expect((await post("/api/auth/otp/verify", { phone, code: otp.codes.get(phone) })).status).toBe(200);
      expect((await post("/api/join", {
        firstName: "Jordan",
        age: 30,
        consent: { sms: true, wording: APPS.love.consent.text },
      })).status).toBe(200);

      const [member] = await sql<{ id: string; person_id: string; phone_hash: string }[]>`
        select m.id, m.person_id, p.phone_hash from network.members m
        join platform.people p on p.id = m.person_id
        join platform.phone_identities ph on ph.person_id = m.person_id
        where m.app_id = 'love' and ph.e164 = ${phone}`;
      expect(member).toBeDefined();

      const rt = s.runtimeFor("love")!;
      const inviterOk = () => rt.scoped(tx =>
        (s as unknown as { invitationOwner(tx: SQL, app: AppInfo, memberId: string, sender?: string): Promise<boolean> })
          .invitationOwner(tx, rt.app, member!.id, phone),
      );

      // Baseline active adult can own invitations
      expect(await inviterOk()).toBe(true);

      // 1. Active person_safety_quarantine blocks until cleared
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at, cleared_at)
        values (${member!.person_id}, 'safety_review', 'ntwrk', true, ${clock.now()}, null)`;
      expect(await inviterOk()).toBe(false);
      await sql`update platform.person_safety_quarantine set active = false, cleared_at = ${clock.now()} where person_id = ${member!.person_id}`;
      expect(await inviterOk()).toBe(true);

      // 2. Active staff_safety_holds blocks
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${member!.person_id}::uuid, 'love', ${randomUUID()}::uuid, ${new Date(clock.now())})`;
      expect(await inviterOk()).toBe(false);
      await sql`delete from platform.staff_safety_holds where person_id = ${member!.person_id}::uuid`;
      expect(await inviterOk()).toBe(true);

      // 3. Active report_safety_carryovers blocks
      await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values ('love', 'love:nyc', 'rep-inv-1', ${member!.person_id}::uuid)`;
      expect(await inviterOk()).toBe(false);
      await sql`delete from platform.report_safety_carryovers where person_id = ${member!.person_id}::uuid`;
      expect(await inviterOk()).toBe(true);

      // 4. Open person_minor_signals blocks
      await sql`insert into platform.person_minor_signals (person_id, at)
        values (${member!.person_id}::uuid, ${new Date(clock.now())})`;
      expect(await inviterOk()).toBe(false);
      await sql`delete from platform.person_minor_signals where person_id = ${member!.person_id}::uuid`;
      expect(await inviterOk()).toBe(true);

      // 5. Expired/future verify:age:fail facets do not block; currently valid staff verify:age:fail facet blocks
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
        values
          ('love', ${`${member!.id}:verify:age:expired`}, ${member!.id}, 'fact', 'expired fail', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now() - 2 * HOUR)}, ${new Date(clock.now() - HOUR)}),
          ('love', ${`${member!.id}:verify:age:future`}, ${member!.id}, 'fact', 'future fail', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now() + HOUR)}, null)`;
      expect(await inviterOk()).toBe(true);
      await sql`delete from network.facets where app_id = 'love' and member_id = ${member!.id}`;

      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
        values ('love', ${`${member!.id}:verify:age:active`}, ${member!.id}, 'fact', 'active fail', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now() - MINUTE)}, null)`;
      expect(await inviterOk()).toBe(false);
      await sql`delete from network.facets where app_id = 'love' and member_id = ${member!.id}`;
      expect(await inviterOk()).toBe(true);

      // 6. age_check_carryovers blocks
      await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${member!.person_id}::uuid, 'love')`;
      expect(await inviterOk()).toBe(false);
      await sql`delete from platform.age_check_carryovers where person_id = ${member!.person_id}::uuid`;
      expect(await inviterOk()).toBe(true);

      // 7. Conflicting birth bounds (ageConflict) block
      const [orig] = await sql<{ birth_lower: number; birth_upper: number }[]>`select birth_lower, birth_upper from platform.people where id = ${member!.person_id}::uuid`;
      await sql`update platform.people set birth_lower = ${orig!.birth_upper + 1}, birth_upper = ${orig!.birth_lower} where id = ${member!.person_id}::uuid`;
      expect(await inviterOk()).toBe(false);
      await sql`update platform.people set birth_lower = ${orig!.birth_lower}, birth_upper = ${orig!.birth_upper} where id = ${member!.person_id}::uuid`;
      expect(await inviterOk()).toBe(true);
    } finally {
      await s.close();
    }
  }, 60_000);
});
