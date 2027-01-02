import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import {
  LEARNING_CONSENT_CONTEXT_PATH,
  NETWORK_LEARNING_ENTRY_SELECTION_SHA256,
  parseLearningConsentContextProof,
  type LearningConsentContextRequest,
} from "../../core/src/svc/learning-consent-context.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { learningConsentContextEndpoint } from "../service/learning-consent-context-endpoint.ts";
import type { NetworkRoutePolicy } from "../service/route-authority.ts";

const NOW = Date.UTC(2026, 9, 17, 12);
const SECRET = "local-learning-consent-safety-fixture-secret";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

const POLICY: NetworkRoutePolicy = {
  authority: {
    version: 1,
    routeId: "fixture-review",
    generation: "generation-one",
    audience: "network-review-fixture",
    realmId: "fixture-realm",
  },
  admitUntil: NOW + 120_000,
  drainUntil: NOW + 180_000,
};

function asNetworkServiceSql(sql: SQL): SQL {
  return {
    begin: <T>(fn: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
      await tx`set local role network_service`;
      return fn(tx);
    }),
  } as unknown as SQL;
}

describe.skipIf(!pgAvailable)("learningConsentContextEndpoint safety and age-authority guards", () => {
  let dbUrl = "";
  let sql: SQL;
  let serviceSql: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("learning_consent_safety");
    sql = new SQL(dbUrl);
    serviceSql = asNetworkServiceSql(sql);
  });

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  async function seedMember(app: "ntwrk" | "love", suffix: string) {
    const personId = randomUUID();
    const memberId = `member-${app}-${suffix}`;
    const phoneHash = `phone-hash-${app}-${suffix}`;
    const e164 = `+1212555${suffix}`;
    const batchId = randomUUID();
    const messageId = `consent-${app}-${suffix}`;
    const text = `collect ${batchId}`;

    await sql`insert into platform.people (id, lowest_age, phone_hash)
      values (${personId}::uuid, 30, ${phoneHash})`;
    await sql`insert into platform.memberships (person_id, app_id, member_id, state, first_name, profile)
      values (${personId}::uuid, ${app}, ${memberId}, 'active', 'Alex', '{}'::jsonb)`;
    await sql`insert into network.members (id, app_id, person_id, name, age, home_city, account_status)
      values (${memberId}, ${app}, ${personId}::uuid, 'Alex', 30, 'nyc', 'active')`;
    await sql`insert into platform.phone_identities (e164, person_id, verified_at, method)
      values (${e164}, ${personId}::uuid, ${new Date(NOW)}, 'inbound_message')`;
    await sql`insert into platform.inbound (id, received_at, arrived_at, status, sender_hash, response, request_hash, network_authority)
      values (
        ${`msg:blooio:${messageId}`},
        ${new Date(NOW)},
        ${new Date(NOW)},
        'done',
        ${phoneHash},
        ${{ outcome: "open", app, memberId }}::jsonb,
        ${digest(`synthetic-signed-${messageId}`)},
        ${POLICY.authority}::jsonb
      )`;
    await sql`insert into network.messages (id, app_id, member_id, direction, body, ts)
      values (${`in:blooio:${messageId}`}, ${app}, ${memberId}, 'inbound', ${text}, ${new Date(NOW)})`;

    const call = async (clockFn: () => number = () => NOW) => {
      const request: LearningConsentContextRequest = {
        version: 1,
        purpose: "network_profile_learning_v1",
        selectionSha256: NETWORK_LEARNING_ENTRY_SELECTION_SHA256,
        review: {
          version: 1,
          channel: "blooio",
          messageId,
          app,
          memberId,
          batchId,
          action: "collect",
          commandSha256: digest(text),
          networkAuthority: POLICY.authority,
          requestNonce: randomUUID(),
        },
      };
      const raw = JSON.stringify(request);
      const headers = await svcSign(SECRET, {
        method: "POST",
        path: LEARNING_CONSENT_CONTEXT_PATH,
        id: `${messageId}:learning-consent:${request.review.requestNonce}`,
        body: raw,
        nowS: Math.floor(NOW / 1000),
      });
      const req = new Request(`http://localhost${LEARNING_CONSENT_CONTEXT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: raw,
      });
      const res = await learningConsentContextEndpoint({
        sql: serviceSql,
        now: clockFn,
        secret: SECRET,
        routePolicy: POLICY,
        reviewEnabled: true,
      }, req);
      const bodyRaw = await res.text();
      return {
        status: res.status,
        headers: res.headers,
        bodyRaw,
        body: JSON.parse(bodyRaw) as Record<string, unknown>,
        request,
        requestRaw: raw,
      };
    };

    return { personId, memberId, phoneHash, e164, call };
  }

  test("refuses open minor signals, staff/report safety holds, safety quarantine, failed age checks, conflicting ages, and missing platform age under network_service FORCE RLS", async () => {
    const f = await seedMember("ntwrk", "0101");

    const initial = await f.call();
    expect(initial.status).toBe(200);
    expect(await svcVerify(SECRET, {
      method: "POST",
      path: LEARNING_CONSENT_CONTEXT_PATH,
      headers: initial.headers,
      body: initial.bodyRaw,
      nowS: Math.floor(NOW / 1000),
    })).toMatchObject({ ok: true });
    expect(parseLearningConsentContextProof(initial.body, initial.request, digest(initial.requestRaw), NOW)).toMatchObject({
      personId: f.personId,
      app: "ntwrk",
      memberId: f.memberId,
    });

    // 1. Open minor signal (platform.person_minor_signals) blocks proof issuance.
    await sql`insert into platform.person_minor_signals (person_id, at) values (${f.personId}::uuid, ${new Date(NOW)})`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.person_minor_signals where person_id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);

    // 2. App-scoped and global staff safety holds block proof issuance.
    const appHoldId = randomUUID();
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${f.personId}::uuid, 'ntwrk', ${appHoldId}::uuid, ${new Date(NOW)})`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.staff_safety_holds where person_id = ${f.personId}::uuid`;

    const globalHoldId = randomUUID();
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${f.personId}::uuid, null, ${globalHoldId}::uuid, ${new Date(NOW)})`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.staff_safety_holds where person_id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);

    // 3. Report safety carryover hold blocks proof issuance.
    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('ntwrk', 'ntwrk:nyc', 'report-safety-1', ${f.personId}::uuid)`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.report_safety_carryovers where person_id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);

    // 4. Active cross-app safety quarantine blocks proof issuance until cleared.
    await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${f.personId}, 'safety_review', 'love', true, ${NOW})`;
    expect((await f.call()).status).toBe(403);
    await sql`update platform.person_safety_quarantine set active = false, cleared_at = ${NOW} where person_id = ${f.personId}`;
    expect((await f.call()).status).toBe(200);

    // 5. Confirmed staff verify:age:fail facet and age_check_carryovers block proof issuance.
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values ('ntwrk', ${`${f.memberId}:verify:age`}, ${f.memberId}, 'fact', 'age check failed', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${new Date(NOW)})`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from network.facets where app_id = 'ntwrk' and member_id = ${f.memberId}`;

    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${f.personId}::uuid, 'ntwrk')`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.age_check_carryovers where person_id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);

    // 6. Conflicting adult birth readings (both >= 18, yet lower >= upper) block proof issuance.
    await sql`update platform.people set birth_date = 19950616, birth_lower = 19950615, birth_upper = 19950616, birth_youngest = 19950616 where id = ${f.personId}::uuid`;
    await sql`insert into platform.age_floor (phone_hash, lowest_age, at, birth_lower, birth_upper, birth_youngest)
      values (${f.phoneHash}, 26, ${new Date(NOW)}, 20000101, 20000102, 20000102)`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.age_floor where phone_hash = ${f.phoneHash}`;
    await sql`update platform.people set birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null where id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);

    // 7. Missing canonical platform age fails closed even when network.members.age is adult.
    await sql`update platform.people set lowest_age = null where id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(403);
    await sql`update platform.people set lowest_age = 30 where id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);

    // 8. Negative clock timestamp fails closed with 503.
    const neg = await f.call(() => -1);
    expect(neg.status).toBe(503);
    expect(neg.body).toEqual({ error: "unavailable" });
  });

  test("refuses currently valid confirmed verify:age:fail facet and age_check_carryovers on adult-only apps (love) while ignoring expired or future facets", async () => {
    const f = await seedMember("love", "0102");
    expect((await f.call()).status).toBe(200);

    // Expired and not-yet-valid staff verify:age:fail facets must not block proof issuance.
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, valid_to)
      values
        ('love', ${`${f.memberId}:verify:age:expired`}, ${f.memberId}, 'fact', 'expired age fail', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${new Date(NOW - 7_200_000)}, ${new Date(NOW - 3_600_000)}),
        ('love', ${`${f.memberId}:verify:age:future`}, ${f.memberId}, 'fact', 'future age fail', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${new Date(NOW + 3_600_000)}, null)`;
    expect((await f.call()).status).toBe(200);
    await sql`delete from network.facets where app_id = 'love' and member_id = ${f.memberId}`;

    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values ('love', ${`${f.memberId}:verify:age`}, ${f.memberId}, 'fact', 'Stripe Identity age check failed', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${new Date(NOW)})`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from network.facets where app_id = 'love' and member_id = ${f.memberId}`;
    expect((await f.call()).status).toBe(200);

    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${f.personId}::uuid, 'love')`;
    expect((await f.call()).status).toBe(403);
    await sql`delete from platform.age_check_carryovers where person_id = ${f.personId}::uuid`;
    expect((await f.call()).status).toBe(200);
  });
});
