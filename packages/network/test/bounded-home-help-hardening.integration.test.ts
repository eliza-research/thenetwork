import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { findExecutable } from "../../core/src/runtime/process.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { staffUser } from "../../../apps/observatory/src/staff.ts";
import type { StaffUser } from "../../../apps/observatory/src/types.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS, type AppId, type AppInfo } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { boundedHomeHelpSenderCurrent, createBoundedHomeHelpAuthority } from "../service/bounded-home-help-authority.ts";
import {
  homeHelpNoticeId, lockHomeHelpNoticeRoster, queueReviewedHomeHelp, reconcileHomeHelpDelivery, stageApprovedHomeHelp,
} from "../service/bounded-home-help-delivery.ts";
import {
  handleBoundedHomeHelpStaff, writeBoundedHomeHelpStaffAudit, type BoundedHomeHelpStaffDeps, type BoundedHomeHelpStaffRoute,
} from "../service/bounded-home-help-staff.ts";
import { BlooioAdapter } from "../service/channel.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { BoundedHomeHelp, type HomeHelpDraft } from "../src/bounded-help.ts";
import { BoundedHomeHelpConsent, type HomeHelpConsentKey } from "../src/bounded-home-help-consent.ts";
import { Mini, START } from "./mini.ts";

const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const db = `network_home_help_hardening_test_${process.pid}`;
const base = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}`;
const app = "ntwrk" as const;
const networkId = "ntwrk:nyc";
const queue = "/safety/home-help";
const requester = { id: "requester", name: "Rae", age: 34, area: "Greenpoint", phone: "+12125550100" };
const helperA = { id: "helper-a", name: "Ari", age: 31, area: "Greenpoint", phone: "+12125550101" };
const helperB = { id: "helper-b", name: "Bryn", age: 29, area: "Greenpoint", phone: "+12125550102" };
const members = [requester, helperA, helperB];
const helperIds = [helperA.id, helperB.id];
const prefs = { categoriesOptIn: ["help"], formats: ["one_to_one", "small_group"], quietHours: [22, 8], maxTravelMinutes: 45, onlyWhenAsked: false };
const draft: HomeHelpDraft = {
  task: "MoveFurniture", area: "Greenpoint", alternative: "NoSuitableService", effortMinutes: 30,
  startsAt: Date.UTC(2026, 9, 6, 18), endsAt: Date.UTC(2026, 9, 6, 19), expiresAt: START + 3 * HOUR,
};

describe.skipIf(!pgAvailable)("bounded home-help authority, staff, and delivery hardening (Postgres)", () => {
  let sql: SQL;
  const clock = new SimClock(START);
  const accountsFor = (tx: SQL) => new Accounts(new PgPeopleStore(tx), { hashKey: "home-help-hardening-fixture", now: () => clock.now(), apps: id => APPS[id] });
  const scoped = <T>(run: (tx: SQL) => Promise<T>, scope: AppId = app) => sql.begin(async tx => {
    await tx.unsafe("set local role network_service");
    await tx`select set_config('app.app_id', ${scope}, true)`;
    return run(tx);
  });

  beforeAll(async () => {
    await cloneTestDb(db);
    sql = new SQL(`${base}/${db}`);
    const mini = new Mini(members, { inlineJudge: holdEveryItem.inline });
    const accounts = accountsFor(sql);
    for (const { id, name, age, area, phone } of members) {
      const person = await accounts.createPerson(phone, "otp_sms", age);
      await accounts.store.putMembership({ app, personId: person.id, memberId: id, state: "active", review: null,
        firstName: name, profile: { homeCity: "New York City", neighborhood: area }, joinedAt: START, leftAt: null });
      await accounts.recordConsent({ app, e164: phone, state: "opted_in", source: "join", at: START - HOUR });
      await sql`insert into network.members (app_id,id,person_id,name,age,home_city,home_area,prefs,joined_at)
        values (${app},${id},${person.id},${name},${age},'nyc',${area},${prefs}::jsonb,${new Date(START)})`;
      await sql`insert into network.presence (app_id,member_id,city,type,areas)
        values (${app},${id},'nyc','home',${sql.array([area], "TEXT")})`;
      if (id !== requester.id) await sql`insert into network.facets
        (app_id,id,member_id,kind,value,tags,privacy_scope,provenance,source,status,confidence,valid_from,observed_at)
        values (${app},${`offer:${id}`},${id},'offer','I can help move furniture',${sql.array(["moving_help"], "TEXT")},
          'matchable','said','chat','confirmed',1,${new Date(START)},${new Date(START)})`;
      for (const answer of ["Hi", "More time outdoors", "Tuesday afternoons", "Small groups are good"]) await mini.say(id, answer);
    }
    const state = mini.net.exportState();
    await sql`insert into network.network_state (id,version,state,saved_at) values (${networkId},${state.version},${state}::jsonb,${new Date(START)})
      on conflict (id) do update set version=excluded.version,state=excluded.state,saved_at=excluded.saved_at`;
  });

  afterAll(async () => {
    await sql?.close();
    const admin = new SQL(`${base}/postgres`);
    try { await admin.unsafe(`drop database if exists ${db} with (force)`); } finally { await admin.close(); }
  });

  function makeAuthority(nowFn: () => number = () => clock.now()) {
    return createBoundedHomeHelpAuthority({
      accountsFor, appInfo: id => APPS[id],
      routeOfMember: (id, city) => id === app && city === "nyc" ? networkId : undefined,
      reviewerAuthorized: async (_tx, reviewer) => reviewer.app === app && reviewer.staffId === "home-help-safety",
      now: nowFn,
    });
  }

  test("handleBoundedHomeHelpStaff snapshots route and staff user once and rejects blank or control-character staff IDs", async () => {
    let closedBy = "";
    const planId = randomUUID();
    const store = new BoundedHomeHelp({
      ownerEligible: async () => true,
      reviewerAuthorized: async (_tx, reviewer) => {
        closedBy = reviewer.staffId;
        return reviewer.app === app && reviewer.staffId === "home-help-safety";
      },
      rosterEligibility: async () => ({ everyoneEligible: true, singletonPreviouslyMet: false }),
    }, () => START);
    await scoped(tx => store.submit(tx, { app, id: planId, requesterId: requester.id, detailsConfirmed: true, alternativeChecked: true, draft }));

    const deps: BoundedHomeHelpStaffDeps = {
      store, transaction: (scope, run) => scoped(run, scope), writeAudit: writeBoundedHomeHelpStaffAudit, now: () => START,
    };

    const blankUser = staffUser("   ", [{ role: "safety", app }], "token");
    const blankRes = await handleBoundedHomeHelpStaff(deps, new Request(`https://staff.test${queue}`), { app, path: queue, user: blankUser });
    expect(blankRes?.status).toBe(403);

    const controlUser = staffUser("safety\u0000actor", [{ role: "safety", app }], "token");
    const controlRes = await handleBoundedHomeHelpStaff(deps, new Request(`https://staff.test${queue}`), { app, path: queue, user: controlUser });
    expect(controlRes?.status).toBe(403);

    let idReads = 0;
    let grantReads = 0;
    const mutatingUser = {} as StaffUser;
    Object.defineProperties(mutatingUser, {
      id: {
        enumerable: true,
        get() {
          idReads += 1;
          return idReads === 1 ? "home-help-safety" : `spoofed-${idReads}`;
        },
      },
      roles: { enumerable: true, value: ["safety"] },
      grants: {
        enumerable: true,
        get() {
          grantReads += 1;
          return grantReads === 1 ? [{ role: "safety", app }] : [];
        },
      },
      via: { enumerable: true, value: "token" },
    });

    const closeReq = new Request(`https://staff.test${queue}/${planId}`, {
      method: "POST", body: JSON.stringify({ action: "close", revision: 1 }),
    });
    const closeRes = await handleBoundedHomeHelpStaff(deps, closeReq, { app, path: `${queue}/${planId}`, user: mutatingUser });
    expect(closeRes?.status).toBe(200);
    expect(idReads).toBe(1);
    expect(grantReads).toBe(1);
    expect(closedBy).toBe("home-help-safety");

    const [auditRow] = await sql<{ actor: string; roles: string[] }[]>`
      select actor, roles from network.staff_audit where app_id=${app} and target_id=${planId} order by id desc limit 1`;
    expect(auditRow).toEqual({ actor: "home-help-safety", roles: ["safety"] });

    const validUser = staffUser("home-help-safety", [{ role: "safety", app }], "token");
    for (const badBody of [
      `{"__proto__":1,"action":"close","revision":1}`,
      JSON.stringify({ action: "nominate", revision: 1, helperIds: [helperA.id, helperA.id] }),
      JSON.stringify({ action: "nominate", revision: 0, helperIds: [helperA.id] }),
      JSON.stringify({ action: "nominate", revision: 1, helperIds: ["bad\u0000id"] }),
    ]) {
      const badDecisionRes = await handleBoundedHomeHelpStaff(
        deps,
        new Request(`https://staff.test${queue}/${planId}`, { method: "POST", body: badBody }),
        { app, path: `${queue}/${planId}`, user: validUser },
      );
      expect(badDecisionRes?.status).toBe(400);
    }
  });

  test("handleBoundedHomeHelpStaff and writeBoundedHomeHelpStaffAudit enforce URL query/fragment hygiene and safe-integer clock bounds", async () => {
    const staff = staffUser("home-help-safety", [{ role: "safety", app }], "token");
    const planId = randomUUID();
    const store = new BoundedHomeHelp(makeAuthority(() => START), () => START);
    await scoped(tx => store.submit(tx, { app, id: planId, requesterId: requester.id, detailsConfirmed: true, alternativeChecked: true, draft }));

    let currentNow = START;
    const deps: BoundedHomeHelpStaffDeps = {
      store, transaction: (scope, run) => scoped(run, scope), writeAudit: writeBoundedHomeHelpStaffAudit, now: () => currentNow,
    };

    for (const badUrl of [
      `https://staff.test${queue}?note=123+Main+St`,
      `https://staff.test${queue}?`,
      `https://staff.test${queue}#frag`,
      `https://staff.test${queue}?app=slop`,
      `https://staff.test/other/path`,
    ]) {
      const res = await handleBoundedHomeHelpStaff(deps, new Request(badUrl), { app, path: queue, user: staff });
      expect(res?.status, badUrl).toBe(400);
    }

    const okScopedUrl = await handleBoundedHomeHelpStaff(
      deps, new Request(`https://staff.test/apps/${app}${queue}?city=nyc`), { app, path: queue, user: staff },
    );
    expect(okScopedUrl?.status).toBe(200);

    currentNow = START + 0.5;
    const badClockRes = await handleBoundedHomeHelpStaff(
      deps,
      new Request(`https://staff.test${queue}/${planId}`, { method: "POST", body: JSON.stringify({ action: "nominate", revision: 1, helperIds }) }),
      { app, path: `${queue}/${planId}`, user: staff },
    );
    expect(badClockRes?.status).toBe(503);
    const [unchanged] = await sql<{ revision: number; phase: string }[]>`
      select revision, phase from network.bounded_home_help where app_id=${app} and id=${planId}`;
    expect(unchanged).toEqual({ revision: 1, phase: "AwaitingHelpers" });

    await expect(scoped(tx => writeBoundedHomeHelpStaffAudit(tx, {
      at: START + 0.25, actor: staff.id, roles: ["safety"], app, mode: "real", ok: true, action: "read_bounded_home_help",
    }))).rejects.toThrow();

    const revoked = Proxy.revocable({ app, path: queue, user: staff } as BoundedHomeHelpStaffRoute, {});
    revoked.revoke();
    const proxyRes = await handleBoundedHomeHelpStaff(deps, new Request(`https://staff.test${queue}`), revoked.proxy);
    expect(proxyRes?.status).toBe(503);
  });

  test("boundedHomeHelpSenderCurrent rejects prototype-key app IDs, revoked proxies, and getter TOCTOU on sender fields", async () => {
    const accounts = accountsFor(sql);
    const protoApp = { ...APPS.ntwrk, id: "toString" as unknown as AppId } as AppInfo;
    expect(await boundedHomeHelpSenderCurrent(accounts, protoApp, { memberId: requester.id, e164: requester.phone })).toBe(false);

    const revokedSender = Proxy.revocable({ memberId: requester.id, e164: requester.phone }, {});
    revokedSender.revoke();
    expect(await boundedHomeHelpSenderCurrent(accounts, APPS.ntwrk, revokedSender.proxy)).toBe(false);

    expect(await boundedHomeHelpSenderCurrent(accounts, APPS.ntwrk, { memberId: "  ", e164: requester.phone })).toBe(false);
    expect(await boundedHomeHelpSenderCurrent(accounts, APPS.ntwrk, { memberId: `bad\u0000id`, e164: requester.phone })).toBe(false);

    let e164Reads = 0;
    let memberReads = 0;
    const sender = {} as { memberId: string; e164: string };
    Object.defineProperties(sender, {
      e164: {
        enumerable: true,
        get() {
          e164Reads += 1;
          return e164Reads === 1 ? requester.phone : helperB.phone;
        },
      },
      memberId: {
        enumerable: true,
        get() {
          memberReads += 1;
          return memberReads === 1 ? requester.id : helperB.id;
        },
      },
    });
    expect(await boundedHomeHelpSenderCurrent(accounts, APPS.ntwrk, sender)).toBe(true);
    expect(e164Reads).toBe(1);
    expect(memberReads).toBe(1);
  });

  test("createBoundedHomeHelpAuthority fails closed on corrupt participation_window JSONB, invalid draft/clock bounds, and mutating helperIds", async () => {
    expect(() => createBoundedHomeHelpAuthority(null as unknown as Parameters<typeof createBoundedHomeHelpAuthority>[0])).toThrow();

    const authority = makeAuthority(() => START);
    expect(await scoped(tx => authority.ownerEligible(tx, { app: "toString" as unknown as AppId, requesterId: requester.id }))).toBe(false);
    expect(await scoped(tx => authority.ownerEligible(tx, { app, requesterId: "bad\u0000id" }))).toBe(false);

    await sql`update network.members set participation_window=${{ state: "paused", from: "not-a-valid-iso-date", until: null, note: null }}::jsonb
      where app_id=${app} and id=${helperB.id}`;
    try {
      const corruptWindow = await scoped(tx => authority.rosterEligibility(tx, { owner: { app, requesterId: requester.id }, draft, helperIds }));
      expect(corruptWindow).toEqual({ everyoneEligible: false, singletonPreviouslyMet: false });
    } finally {
      await sql`update network.members set participation_window=null where app_id=${app} and id=${helperB.id}`;
    }

    const badDraft = { ...draft, startsAt: draft.endsAt, endsAt: draft.startsAt };
    expect(await scoped(tx => authority.rosterEligibility(tx, { owner: { app, requesterId: requester.id }, draft: badDraft, helperIds })))
      .toEqual({ everyoneEligible: false, singletonPreviouslyMet: false });

    const badClockAuthority = makeAuthority(() => Number.NaN);
    expect(await scoped(tx => badClockAuthority.ownerEligible(tx, { app, requesterId: requester.id }))).toBe(false);
    expect(await scoped(tx => badClockAuthority.rosterEligibility(tx, { owner: { app, requesterId: requester.id }, draft, helperIds })))
      .toEqual({ everyoneEligible: false, singletonPreviouslyMet: false });

    let spreadCount = 0;
    const mutatingHelpers = new Proxy([helperA.id, helperB.id], {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          spreadCount += 1;
          if (spreadCount > 1) return [][Symbol.iterator]();
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const okEligible = await scoped(tx => authority.rosterEligibility(tx, {
      owner: { app, requesterId: requester.id }, draft, helperIds: mutatingHelpers,
    }));
    expect(okEligible).toEqual({ everyoneEligible: true, singletonPreviouslyMet: false });
    expect(spreadCount).toBe(1);
  });

  test("homeHelpNoticeId, lockHomeHelpNoticeRoster, and reconcileHomeHelpDelivery guard malformed IDs, cross-app plan keys, and blank provider receipts", async () => {
    expect(homeHelpNoticeId(undefined as unknown as string)).toBeUndefined();

    await expect(scoped(async tx => {
      await lockHomeHelpNoticeRoster(tx, app, "not-a-uuid", requester.id);
      const [ok] = await tx<{ one: number }[]>`select 1 as one`;
      return ok?.one;
    })).resolves.toBe(1);

    const localClock = new SimClock(START);
    const localAccounts = (tx: SQL) => new Accounts(new PgPeopleStore(tx), {
      hashKey: "home-help-hardening-fixture", now: () => localClock.now(), apps: id => APPS[id],
    });
    const authority = createBoundedHomeHelpAuthority({
      accountsFor: localAccounts, appInfo: id => APPS[id],
      routeOfMember: (id, city) => id === app && city === "nyc" ? networkId : undefined,
      reviewerAuthorized: async (_tx, reviewer) => reviewer.app === app && reviewer.staffId === "home-help-safety",
      now: () => localClock.now(),
    });
    const plans = new BoundedHomeHelp(authority, () => localClock.now());
    const consent = new BoundedHomeHelpConsent(
      plans, (tx, scope, actor) => boundedHomeHelpSenderCurrent(localAccounts(tx), APPS[scope], actor), () => localClock.now(),
    );
    const planId = randomUUID();
    const key: HomeHelpConsentKey = { app, id: planId, revision: 2 };
    await scoped(async tx => {
      await plans.submit(tx, { app, id: planId, requesterId: requester.id, detailsConfirmed: true, alternativeChecked: true, draft });
      await plans.proposeRoster(tx, { app, id: planId, revision: 1, helperIds });
      await plans.approve(tx, { app, id: planId, revision: 2, helperIds, staffId: "home-help-safety" });
      expect(await consent.stage(tx, key)).toBe(true);
    });

    const ownerNotice = await scoped(tx => consent.pendingNotice(tx, { ...key, recipientId: requester.id }));
    if (!ownerNotice) throw new Error("Missing staged owner notice");
    const deliveryId = `home-help-consent:${ownerNotice.noticeId}`;

    localClock.set(START + 2_000);
    await sql`insert into platform.outbound
      (id,app_id,member_id,line,to_address,kind,body,fingerprint,time_zone,status,next_attempt_at,created_at,updated_at,sent_at,provider_message_ids)
      values (${deliveryId},${app},${requester.id},'+12125550199',${requester.phone},'transactional','card','fp-home-help','America/New_York',
        'sent',${new Date(START + 1_000)},${new Date(START)},${new Date(START + 1_000)},${new Date(START + 1_000)},'[""]'::jsonb)`;

    await scoped(tx => reconcileHomeHelpDelivery(tx, consent, app, requester.id, key));
    const [afterBlankProviderId] = await scoped(tx => tx<{ phase: string }[]>`
      select phase from network.bounded_home_help_consent where app_id=${app} and notice_id=${ownerNotice.noticeId}::uuid`);
    expect(afterBlankProviderId?.phase).toBe("Pending");

    await sql`update platform.outbound set provider_message_ids='["prov-msg-1"]'::jsonb where id=${deliveryId}`;

    await scoped(tx => reconcileHomeHelpDelivery(tx, consent, app, requester.id, { app: "slop", id: planId, revision: 2 }));
    await scoped(tx => reconcileHomeHelpDelivery(tx, consent, app, requester.id, { app, id: undefined as unknown as string, revision: 2 }));
    await scoped(tx => reconcileHomeHelpDelivery(tx, consent, app, requester.id, { app, id: "not-a-uuid", revision: 2 }));
    const [afterMismatchedKeys] = await scoped(tx => tx<{ phase: string }[]>`
      select phase from network.bounded_home_help_consent where app_id=${app} and notice_id=${ownerNotice.noticeId}::uuid`);
    expect(afterMismatchedKeys?.phase).toBe("Pending");

    await scoped(tx => reconcileHomeHelpDelivery(tx, consent, app, requester.id, key));
    const [afterExactKey] = await scoped(tx => tx<{ phase: string }[]>`
      select phase from network.bounded_home_help_consent where app_id=${app} and notice_id=${ownerNotice.noticeId}::uuid`);
    expect(afterExactKey?.phase).toBe("Sent");
  });

  test("stageApprovedHomeHelp and queueReviewedHomeHelp handle empty city lists and reject non-integer or NaN timestamps cleanly", async () => {
    const localClock = new SimClock(START);
    const localAccounts = (tx: SQL) => new Accounts(new PgPeopleStore(tx), {
      hashKey: "home-help-hardening-fixture", now: () => localClock.now(), apps: id => APPS[id],
    });
    const authority = createBoundedHomeHelpAuthority({
      accountsFor: localAccounts, appInfo: id => APPS[id],
      routeOfMember: (id, city) => id === app && city === "nyc" ? networkId : undefined,
      reviewerAuthorized: async (_tx, reviewer) => reviewer.app === app && reviewer.staffId === "home-help-safety",
      now: () => localClock.now(),
    });
    const plans = new BoundedHomeHelp(authority, () => localClock.now());
    const consent = new BoundedHomeHelpConsent(
      plans, (tx, scope, actor) => boundedHomeHelpSenderCurrent(localAccounts(tx), APPS[scope], actor), () => localClock.now(),
    );
    const planId = randomUUID();
    await scoped(async tx => {
      await plans.submit(tx, { app, id: planId, requesterId: requester.id, detailsConfirmed: true, alternativeChecked: true, draft });
      await plans.proposeRoster(tx, { app, id: planId, revision: 1, helperIds });
      await plans.approve(tx, { app, id: planId, revision: 2, helperIds, staffId: "home-help-safety" });
    });

    const asked: Array<{ recipientId: string; deliveryId: string }> = [];
    const adapter = Object.create(BlooioAdapter.prototype) as BlooioAdapter;
    const rt = {
      app: APPS.ntwrk,
      adapter,
      scoped: <T>(fn: (tx: SQL) => Promise<T>) => scoped(fn, app),
      addressOf: (id: string) => members.find(m => m.id === id)?.phone,
      unitOfWork: async (fn: (net: { askReviewedHomeHelpConsent(input: { recipientId: string; deliveryId: string }): void }) => Promise<void>) => {
        await fn({ askReviewedHomeHelpConsent: input => { asked.push({ recipientId: input.recipientId, deliveryId: input.deliveryId }); } });
      },
    } as unknown as NetworkRuntime;

    await stageApprovedHomeHelp(rt, consent, Number.NaN);
    await stageApprovedHomeHelp(rt, consent, START + 0.5);
    expect(await scoped(tx => tx`select 1 from network.bounded_home_help_consent where plan_id=${planId}::uuid`)).toHaveLength(0);

    await stageApprovedHomeHelp(rt, consent, START);
    expect(await scoped(tx => tx`select 1 from network.bounded_home_help_consent where plan_id=${planId}::uuid`)).toHaveLength(3);

    await queueReviewedHomeHelp(rt, consent, [], START);
    await queueReviewedHomeHelp(rt, consent, ["nyc"], Number.NaN);
    await queueReviewedHomeHelp(rt, consent, ["nyc"], START + 0.5);
    expect(asked).toEqual([]);

    await queueReviewedHomeHelp(rt, consent, ["nyc"], START);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.recipientId).toBe(requester.id);
  });
});
