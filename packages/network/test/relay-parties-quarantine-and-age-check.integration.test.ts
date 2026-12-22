import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { START } from "./mini.ts";

const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DB = `network_relay_parties_safety_${process.pid}`;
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

describe.runIf(pgAvailable)("relayParties safety quarantine and adult failed age-check enforcement", () => {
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

  test("marks actively quarantined members held and blocks adults with currently valid staff verify:age:fail facets", async () => {
    const clock = new SimClock(START);
    const otp = new FakeOtp();
    const s = new NetworkService({
      url: URL_,
      clock,
      instance: "relay-safety",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc" }],
      tokens: "admin:adm-tok,safety:saf-tok,reviewer:rev-tok",
      webhookSecret: "whsec_relay_safety",
      network: { seed: 1 },
      publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
    });

    try {
      await s.start();
      const phone = "+12125550191";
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
        firstName: "Avery",
        age: 29,
        consent: { sms: true, wording: APPS.love.consent.text },
      })).status).toBe(200);

      const [member] = await sql<{ id: string; person_id: string }[]>`
        select m.id, m.person_id from network.members m
        join platform.phone_identities ph on ph.person_id = m.person_id
        where m.app_id = 'love' and ph.e164 = ${phone}`;
      expect(member).toBeDefined();

      const rt = s.runtimeFor("love")!;
      const readParty = async () => (await rt.relayParties([member!.id])).get(member!.id)!;

      // Baseline active adult
      expect(await readParty()).toMatchObject({ adult: true, held: false, optedOut: false });

      // Active person_safety_quarantine must set held: true
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at, cleared_at)
        values (${member!.person_id}, 'safety_review', 'ntwrk', true, ${clock.now()}, null)`;
      expect((await readParty()).held).toBe(true);

      // Clearing quarantine restores held: false
      await sql`update platform.person_safety_quarantine set active = false, cleared_at = ${clock.now()} where person_id = ${member!.person_id}`;
      expect((await readParty()).held).toBe(false);

      // Expired or not-yet-valid staff verify:age:fail facets must NOT block adult
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
        values
          ('love', ${member!.id + ":verify:age:expired"}, ${member!.id}, 'fact', 'expired fail', array['verify:age:fail'], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now() - 2 * HOUR)}, ${new Date(clock.now() - HOUR)}),
          ('love', ${member!.id + ":verify:age:future"}, ${member!.id}, 'fact', 'future fail', array['verify:age:fail'], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now() + HOUR)}, null)`;
      expect((await readParty()).adult).toBe(true);

      // Currently valid confirmed staff verify:age:fail facet must set adult: false
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
        values ('love', ${member!.id + ":verify:age:active"}, ${member!.id}, 'fact', 'failed age check', array['verify:age:fail'], 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(clock.now() - MINUTE)}, null)`;
      expect((await readParty()).adult).toBe(false);
    } finally {
      await s.close();
    }
  }, 60_000);
});
