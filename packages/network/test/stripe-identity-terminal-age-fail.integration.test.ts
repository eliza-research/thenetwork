import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";
import {
  createMemoryStripeIdentityStore,
  createPgStripeIdentityStore,
  handleStripeIdentityWebhookEvent,
  signStripeIdentityWebhookPayload,
  STRIPE_IDENTITY_WEBHOOK_PATH,
  type StripeIdentityStore,
  type StripeIdentityWebhookEvent,
  type VerificationFacetWrite,
} from "../service/stripe-identity.ts";

const NOW_MS = Date.UTC(2026, 11, 21, 18);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const WEBHOOK_SECRET = "whsec_test_stripe_identity_terminal";
const ADULT = { year: 2002, month: 4, day: 1 };
const MINOR = { year: 2011, month: 4, day: 1 };

function makeVerifiedEvent(personId: string, sessionId: string, dob: typeof ADULT): StripeIdentityWebhookEvent {
  return {
    id: `evt_${sessionId}`,
    type: "identity.verification_session.verified",
    created: NOW_SEC,
    data: { object: { id: sessionId, status: "verified", metadata: { person_id: personId }, verified_outputs: { dob } } },
  };
}

function verify(store: StripeIdentityStore, personId: string, sessionId: string, dob: typeof ADULT) {
  return handleStripeIdentityWebhookEvent({
    event: makeVerifiedEvent(personId, sessionId, dob), store, nowMs: NOW_MS, env: {},
  });
}

const blocked = {
  ageTag: "verify:age:fail",
  livenessTag: null,
  allowsDating: false,
  allowsWork: false,
  allowsAdultFriendship: false,
  allowsTeenFriendship: false,
};

function writes(memberId: string, result: VerificationFacetWrite["result"]): VerificationFacetWrite[] {
  return (["age", "liveness"] as const).map<VerificationFacetWrite>(check => ({
    appId: "love", memberId, check, result, value: `Identity ${check} ${result}`, atMs: NOW_MS,
  }));
}

describe("Stripe Identity terminal failures", () => {
  test("a new adult session cannot undo a spoofed adult claim", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: { person: [{ appId: "love", memberId: "love_1", claimedAge: 24 }] },
    });
    expect(await verify(store, "person", "vs_minor", MINOR)).toMatchObject({ outcome: "age_spoof_minor", ...blocked });
    expect(await verify(store, "person", "vs_adult_retry", ADULT)).toMatchObject(blocked);
    expect(store.sessions.get("vs_adult_retry")).toMatchObject({ status: "failed_policy", outcome: "age_check_blocked" });
    expect(store.facets.get("love:love_1:verify:age")?.result).toBe("fail");
    expect(store.facets.has("love:love_1:verify:liveness")).toBe(false);
  });

  test("both checks can change from pass to fail and reject a stale pass", async () => {
    const store = createMemoryStripeIdentityStore();
    await store.writeVerificationFacets(writes("love_1", "pass"));
    expect([...store.facets.values()]).toEqual(writes("love_1", "pass"));
    await store.writeVerificationFacets(writes("love_1", "fail"));
    await store.writeVerificationFacets(writes("love_1", "pass"));
    expect([...store.facets.values()]).toEqual(writes("love_1", "fail"));
  });
});

describe.skipIf(!pgAvailable)("Stripe Identity across apps under network_service and platform_service", () => {
  let url: string;
  let adminSql: SQL;
  let networkSql: SQL;
  let platformSql: SQL;

  beforeAll(async () => {
    url = await migratedDb("stripe_terminal_age");
    adminSql = new SQL({ url, max: 1 });
    networkSql = new SQL({ url, max: 1 });
    platformSql = new SQL({ url, max: 1 });
    await networkSql`set role network_service`;
    await platformSql`set role platform_service`;
  }, 60_000);

  afterAll(async () => {
    await networkSql?.close();
    await platformSql?.close();
    await adminSql?.close();
    if (url) await dropDb(url);
  });

  async function seedPerson() {
    const personId = randomUUID();
    const loveMemberId = `love_${personId}`;
    const frMemberId = `friendship_${personId}`;
    await adminSql`insert into platform.people (id, lowest_age, phone_hash) values (${personId}::uuid, 24, ${personId})`;
    await adminSql`insert into network.members (id, app_id, name, home_city, account_status, age, person_id)
      values (${loveMemberId}, 'love', 'Alex', 'nyc', 'active', 24, ${personId}::uuid),
             (${frMemberId}, 'friendship', 'Alex', 'nyc', 'active', 24, ${personId}::uuid)`;
    const facets = () => adminSql<{ id: string; tags: string[]; revision: number }[]>`
      select id, tags, revision from network.facets
      where member_id in (${loveMemberId}, ${frMemberId}) order by id`;
    const store = createPgStripeIdentityStore({ networkSql, platformSql });
    return { personId, loveMemberId, frMemberId, facets, store };
  }

  test("adult pass becomes a failure at 15 and stays failed after a fresh adult session", async () => {
    const { personId, loveMemberId, frMemberId, facets, store } = await seedPerson();
    expect(await verify(store, personId, "vs_pg_adult", ADULT)).toMatchObject({ outcome: "verified_adult" });
    expect((await facets()).filter(f => f.tags.includes("verify:age:pass"))).toHaveLength(2);
    expect(await verify(store, personId, "vs_pg_minor", MINOR)).toMatchObject({ outcome: "age_spoof_minor", ...blocked });
    const restarted = createPgStripeIdentityStore({ networkSql, platformSql });
    expect(await verify(restarted, personId, "vs_pg_adult_retry", ADULT)).toMatchObject(blocked);
    const members = await restarted.listMembersForPerson(personId);
    expect(members.map(m => m.claimedAge)).toEqual([15, 15]);
    expect(await facets()).toEqual([frMemberId, loveMemberId].flatMap(id => [
      { id: `${id}:verify:age`, tags: ["verify:age:fail"], revision: 2 },
      { id: `${id}:verify:liveness`, tags: ["verify:liveness:pass"], revision: 1 },
    ]));
  });

  test("a confirmed failure on one app blocks passes on both even with adult ages", async () => {
    const { personId, loveMemberId, facets, store } = await seedPerson();
    await store.writeVerificationFacets(writes(loveMemberId, "fail"));
    await store.writeVerificationFacets(writes(loveMemberId, "pass"));
    expect(await verify(store, personId, "vs_pg_linked", ADULT)).toMatchObject(blocked);
    expect(await facets()).toEqual([
      { id: `${loveMemberId}:verify:age`, tags: ["verify:age:fail"], revision: 1 },
      { id: `${loveMemberId}:verify:liveness`, tags: ["verify:liveness:fail"], revision: 1 },
    ]);
  });

  test("the phone age floor wins over adult member and person ages", async () => {
    const { personId, store } = await seedPerson();
    await adminSql`insert into platform.age_floor (phone_hash, lowest_age, at) values (${personId}, 15, ${new Date(NOW_MS)})`;
    expect((await store.listMembersForPerson(personId)).map(m => m.claimedAge)).toEqual([15, 15]);
    expect(await verify(store, personId, "vs_pg_floor", ADULT)).toMatchObject({ outcome: "age_spoof_poser", ...blocked });
  });

  test("an open minor signal blocks an adult session on every app", async () => {
    const { personId, facets, store } = await seedPerson();
    await adminSql`insert into platform.person_minor_signals (person_id, at) values (${personId}::uuid, ${new Date(NOW_MS)})`;
    expect(await verify(store, personId, "vs_pg_signal", ADULT)).toMatchObject(blocked);
    expect(await facets()).toHaveLength(0);
  });

  test("missing and deleted people have no targets and a late webhook writes no facets", async () => {
    const { personId, facets, store } = await seedPerson();
    expect(await store.listMembersForPerson(randomUUID())).toEqual([]);
    await adminSql`update platform.people set deleted_at = ${new Date(NOW_MS)} where id = ${personId}::uuid`;
    expect(await store.listMembersForPerson(personId)).toEqual([]);
    expect(await verify(store, personId, "vs_pg_deleted", ADULT)).toMatchObject({ updatedMembers: [], ...blocked });
    expect(await facets()).toHaveLength(0);
  });

  test("the signed HTTP webhook invalidates every runtime cache only on success", async () => {
    const { personId, facets } = await seedPerson();
    const service = new NetworkService({
      url, clock: new SimClock(NOW_MS), log: () => {}, photoStorage: null, notify: false,
      env: { PLATFORM_ENV: "dev", STRIPE_IDENTITY_WEBHOOK_SECRET: WEBHOOK_SECRET },
      networks: [{ id: "love:nyc" }, { id: "friendship:nyc" }],
    });
    try {
      const invalidations = [...service.runtimes.values()].map(rt => vi.spyOn(rt, "invalidateSnapshotCache"));
      expect(invalidations).toHaveLength(2);
      const body = JSON.stringify(makeVerifiedEvent(personId, "vs_pg_http", MINOR));
      const post = (secret: string) => service.fetch(new Request(`http://localhost${STRIPE_IDENTITY_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "stripe-signature": signStripeIdentityWebhookPayload(body, secret, NOW_SEC) },
        body,
      }));
      expect((await post("whsec_wrong")).status).toBe(401);
      for (const invalidate of invalidations) expect(invalidate).not.toHaveBeenCalled();
      const res = await post(WEBHOOK_SECRET);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ handled: true, outcome: "age_spoof_minor", ...blocked });
      expect((await facets()).map(f => f.tags)).toEqual([["verify:age:fail"], ["verify:age:fail"]]);
      for (const invalidate of invalidations) expect(invalidate).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
    }
  }, 60_000);
});
