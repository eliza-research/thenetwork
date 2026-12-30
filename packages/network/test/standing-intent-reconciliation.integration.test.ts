import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { APPS, type AppId } from "@thenetwork/platform/apps";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";
import { reconcileLegacyIntentRows } from "../service/standing-intent-reconciliation.ts";
import type { NetworkState } from "../src/network.ts";
import { START } from "./mini.ts";

type MemberJSON = NetworkState["members"][number];

describe.skipIf(!pgAvailable)("standing intent legacy reconciliation hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  const clock = new SimClock(START + 2 * DAY);

  const cleanPersonId = randomUUID();
  const bannedPersonId = randomUUID();
  const staffHeldPersonId = randomUUID();
  const reportHeldPersonId = randomUUID();

  const cleanMemberId = "member-reconcile-clean";
  const bannedMemberId = "member-reconcile-banned";
  const staffHeldMemberId = "member-reconcile-staff-held";
  const reportHeldMemberId = "member-reconcile-report-held";

  const scoped = <T>(app: AppId, run: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
    await tx.unsafe("set local role network_service");
    await tx`select set_config('app.app_id', ${app}, true)`;
    return run(tx);
  });

  const makeState = (savedAt: number, members: Partial<MemberJSON>[]): NetworkState => ({
    version: 1,
    savedAt,
    matchingEnabled: false,
    members: members as MemberJSON[],
    opps: [],
    requests: [],
    queued: [],
    deferred: [],
    declinedIds: [],
    blocks: [],
    avoid: [],
    declined: [],
    feedback: [],
    interactions: [],
    asks: [],
    vouchedSkills: [],
    invitedIds: [],
    trust: { vouches: [], reports: [], holds: [] } as unknown as NetworkState["trust"],
    cases: [],
    caseSeq: 0,
    counters: {} as NetworkState["counters"],
    gateReasons: {},
    lastRunDay: "2026-11-16",
    lastTick: savedAt,
    tickGap: 0,
    seq: 1,
    oppSeq: 1,
    reqSeq: 1,
  });

  beforeAll(async () => {
    url = await migratedDb("standing_intent_reconciliation_hardening");
    sql = new SQL(url);
    const joinedAt = new Date(START);
    for (const [pid, mid, name] of [
      [cleanPersonId, cleanMemberId, "Ari"],
      [bannedPersonId, bannedMemberId, "Blair"],
      [staffHeldPersonId, staffHeldMemberId, "Casey"],
      [reportHeldPersonId, reportHeldMemberId, "Drew"],
    ] as const) {
      await sql`insert into platform.people (id, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest)
        values (${pid}, 30, 19960510, 19960509, 19960510, 19960510)`;
      await sql`insert into network.members (app_id, id, person_id, name, age, home_city, home_area, account_status, opted_out, joined_at)
        values ('friendship', ${mid}, ${pid}, ${name}, 30, 'nyc', 'Chelsea', 'active', false, ${joinedAt})`;
      await sql`insert into platform.memberships (person_id, app_id, member_id, state, review, joined_at)
        values (${pid}, 'friendship', ${mid}, 'active', null, ${joinedAt})`;
    }

    await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
      values (${randomUUID()}, 'person', ${bannedPersonId}::uuid, 'test ban', 'staff-1', ${joinedAt})`;
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${staffHeldPersonId}::uuid, null, ${randomUUID()}::uuid, ${joinedAt})`;
    await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
      values ('friendship', 'friendship:nyc', 'rep-open-1', ${reportHeldPersonId}::uuid)`;
  });

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("reconcileLegacyIntentRows rejects post-9999 and negative savedAt or invalid now values without crashing PostgreSQL 16 with 22009", async () => {
    const now = clock.now();
    const createdAt = new Date(now - DAY);
    await sql`insert into network.intents (app_id, id, member_id, objective, category, status, horizon_days, created_at)
      values ('friendship', 'int-clock-bounds', ${cleanMemberId}, 'Climbing partner', 'hobby', 'active', 60, ${createdAt})`;
    try {
      await scoped("friendship", async tx => {
        const post9999State = makeState(253_402_300_800_000, [
          { id: cleanMemberId, intentControls: { "stored:int-clock-bounds": "PauseControl" } },
        ]);
        await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], post9999State, 300_000_000_000_000, new Set());

        const negativeSavedState = makeState(-1, [
          { id: cleanMemberId, intentControls: { "stored:int-clock-bounds": "CloseControl" } },
        ]);
        await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], negativeSavedState, now, new Set());

        const validState = makeState(now, [
          { id: cleanMemberId, intentControls: { "stored:int-clock-bounds": "CloseControl" } },
        ]);
        for (const badNow of [Number.POSITIVE_INFINITY, Number.NaN, -10, now + 0.5, 253_402_300_800_000]) {
          await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], validState, badNow, new Set());
        }

        const [row] = await tx<{ status: string }[]>`select status from network.intents
          where app_id = 'friendship' and id = 'int-clock-bounds'`;
        expect(row?.status).toBe("active");
      });
    } finally {
      await sql`delete from network.intents where app_id = 'friendship' and id = 'int-clock-bounds'`;
    }
  });

  test("reconcileLegacyIntentRows filters NUL-byte, C0/DEL, and lone-surrogate control keys, member IDs, and homes while reconciling valid sibling controls", async () => {
    const now = clock.now();
    const createdAt = new Date(now - DAY);
    await sql`insert into network.intents (app_id, id, member_id, objective, category, status, horizon_days, created_at)
      values ('friendship', 'int-sibling-good', ${cleanMemberId}, 'Running group', 'hobby', 'active', 60, ${createdAt})`;
    try {
      await scoped("friendship", async tx => {
        const state = makeState(now, [
          {
            id: cleanMemberId,
            intentControls: {
              "stored:int-sibling-good": "PauseControl",
              "stored:int-nul\u0000": "CloseControl",
              "stored:int-ctrl\u0007": "PauseControl",
              "stored:int-surr\ud800": "CloseControl",
            },
          },
          {
            id: "member-bad\u0000",
            intentControls: { "stored:int-bad-member": "CloseControl" },
          },
          {
            id: "member-surr\ud800",
            intentControls: { "stored:int-surr-member": "CloseControl" },
          },
        ]);

        await reconcileLegacyIntentRows(tx, "unknown-app", ["nyc"], state, now, new Set());
        const [beforeValidApp] = await tx<{ status: string }[]>`select status from network.intents
          where app_id = 'friendship' and id = 'int-sibling-good'`;
        expect(beforeValidApp?.status).toBe("active");

        await reconcileLegacyIntentRows(tx, "friendship", ["nyc", "sf\u0000", "", "la\ud800"], state, now, new Set());
        const [afterValidApp] = await tx<{ status: string }[]>`select status from network.intents
          where app_id = 'friendship' and id = 'int-sibling-good'`;
        expect(afterValidApp?.status).toBe("paused");
      });
    } finally {
      await sql`delete from network.intents where app_id = 'friendship' and id = 'int-sibling-good'`;
    }
  });

  test("reconcileLegacyIntentRows tolerates malformed legacy state snapshots, ignores prototype-inherited control keys, and merges duplicate member entries with CloseControl priority", async () => {
    const now = clock.now();
    const createdAt = new Date(now - DAY);
    await sql`insert into network.intents (app_id, id, member_id, objective, category, status, horizon_days, created_at)
      values ('friendship', 'int-proto-guard', ${cleanMemberId}, 'Chess match', 'hobby', 'active', 60, ${createdAt}),
             ('friendship', 'int-dup-merge', ${cleanMemberId}, 'Book club', 'hobby', 'active', 60, ${createdAt})`;
    try {
      await scoped("friendship", async tx => {
        await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], null as unknown as NetworkState, now, new Set());
        await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], { savedAt: now } as unknown as NetworkState, now, new Set());

        const protoControls = Object.create({ "stored:int-proto-guard": "CloseControl" }) as Record<string, "PauseControl" | "CloseControl">;
        const state = makeState(now, [
          null as unknown as MemberJSON,
          { id: cleanMemberId, intentControls: ["PauseControl"] as unknown as MemberJSON["intentControls"] },
          { id: cleanMemberId, intentControls: protoControls },
          { id: cleanMemberId, intentControls: { "stored:int-dup-merge": "CloseControl" } },
          { id: cleanMemberId, intentControls: { "stored:int-dup-merge": "PauseControl" } },
        ]);

        await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], state, now, new Set());
        const rows = await tx<{ id: string; status: string }[]>`select id, status from network.intents
          where app_id = 'friendship' and id in ('int-proto-guard', 'int-dup-merge') order by id`;
        expect([...rows]).toEqual([
          { id: "int-dup-merge", status: "closed" },
          { id: "int-proto-guard", status: "active" },
        ]);
      });
    } finally {
      await sql`delete from network.intents where app_id = 'friendship' and id in ('int-proto-guard', 'int-dup-merge')`;
    }
  });

  test("reconcileLegacyIntentRows binds app.age_as_of, skips banned owners, and still applies restrictive PauseControl and CloseControl for staff-held and report-held owners", async () => {
    const now = clock.now();
    const createdAt = new Date(now - DAY);
    await sql`insert into network.intents (app_id, id, member_id, objective, category, status, horizon_days, created_at)
      values ('friendship', 'int-auth-clean', ${cleanMemberId}, 'Tennis', 'hobby', 'active', 60, ${createdAt}),
             ('friendship', 'int-auth-banned', ${bannedMemberId}, 'Tennis', 'hobby', 'active', 60, ${createdAt}),
             ('friendship', 'int-auth-staff-held', ${staffHeldMemberId}, 'Tennis', 'hobby', 'active', 60, ${createdAt}),
             ('friendship', 'int-auth-report-held', ${reportHeldMemberId}, 'Tennis', 'hobby', 'active', 60, ${createdAt})`;
    try {
      await scoped("friendship", async tx => {
        await tx`select set_config('app.age_as_of', 'invalid-clock-token', true)`;
        const state = makeState(now, [
          { id: cleanMemberId, intentControls: { "stored:int-auth-clean": "PauseControl" } },
          { id: bannedMemberId, intentControls: { "stored:int-auth-banned": "CloseControl" } },
          { id: staffHeldMemberId, intentControls: { "stored:int-auth-staff-held": "CloseControl" } },
          { id: reportHeldMemberId, intentControls: { "stored:int-auth-report-held": "PauseControl" } },
        ]);

        await reconcileLegacyIntentRows(tx, "friendship", ["nyc"], state, now, new Set());

        const [clockSetting] = await tx<{ val: string }[]>`select current_setting('app.age_as_of', true) as val`;
        expect(clockSetting?.val).toBe(new Date(now).toISOString());

        const rows = await tx<{ id: string; status: string }[]>`select id, status from network.intents
          where app_id = 'friendship' and id like 'int-auth-%' order by id`;
        expect([...rows]).toEqual([
          { id: "int-auth-banned", status: "active" },
          { id: "int-auth-clean", status: "paused" },
          { id: "int-auth-report-held", status: "paused" },
          { id: "int-auth-staff-held", status: "closed" },
        ]);
      });
    } finally {
      await sql`delete from network.intents where app_id = 'friendship' and id like 'int-auth-%'`;
    }
  });

  test("NetworkRuntime first normal save persists legacyIntentRowsReconciled while applying restrictive controls for safety-held members, skipping banned members, and ignoring control-character keys", async () => {
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      notify: false,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc" }],
    });
    const cleanPhone = "+12125550941";
    const heldPhone = "+12125550942";
    const bannedRuntimePhone = "+12125550944";
    let joinedCleanId = "";
    let joinedHeldId = "";
    let joinedBannedId = "";
    try {
      await service.start();
      const joinedClean = await service.accounts.join(APPS.friendship, { e164: cleanPhone, personId: null }, {
        firstName: "Morgan",
        age: 31,
        homeCity: "nyc",
        neighborhood: "Chelsea",
        interests: ["hiking"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      const joinedHeld = await service.accounts.join(APPS.friendship, { e164: heldPhone, personId: null }, {
        firstName: "Riley",
        age: 31,
        homeCity: "nyc",
        neighborhood: "Chelsea",
        interests: ["hiking"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      const joinedBanned = await service.accounts.join(APPS.friendship, { e164: bannedRuntimePhone, personId: null }, {
        firstName: "Jordan",
        age: 31,
        homeCity: "nyc",
        neighborhood: "Chelsea",
        interests: ["hiking"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      if (!joinedClean.ok || !joinedHeld.ok || !joinedBanned.ok) throw new Error("Fixture join failed");
      joinedCleanId = joinedClean.membership.memberId;
      joinedHeldId = joinedHeld.membership.memberId;
      joinedBannedId = joinedBanned.membership.memberId;

      const now = clock.now();
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${joinedHeld.membership.personId}::uuid, 'friendship', ${randomUUID()}::uuid, ${new Date(now - HOUR)})`;
      await sql`insert into platform.bans (id, scope, person_id, reason, banned_by, at)
        values (${randomUUID()}, 'person', ${joinedBanned.membership.personId}::uuid, 'runtime ban fixture', 'staff-1', ${new Date(now - HOUR)})`;
      await sql`insert into network.intents (app_id, id, member_id, objective, category, status, horizon_days, created_at)
        values ('friendship', 'int-runtime-clean', ${joinedCleanId}, 'Trail running', 'hobby', 'active', 60, ${new Date(now - HOUR)}),
               ('friendship', 'int-runtime-held', ${joinedHeldId}, 'Trail running', 'hobby', 'active', 60, ${new Date(now - HOUR)}),
               ('friendship', 'int-runtime-banned', ${joinedBannedId}, 'Trail running', 'hobby', 'active', 60, ${new Date(now - HOUR)})`;

      const runtime = service.runtimes.get("friendship:nyc")!;
      await runtime.unitOfWork(() => {});

      const [prior] = await sql<{ state: NetworkState }[]>`select state from network.network_state where id = 'friendship:nyc'`;
      const legacyState = prior!.state;
      legacyState.savedAt = now;
      delete legacyState.legacyIntentRowsReconciled;
      const cleanBase = legacyState.members.find(m => m.id === joinedCleanId)!;
      const heldBase = legacyState.members.find(m => m.id === joinedHeldId)!;
      const bannedBase = legacyState.members.find(m => m.id === joinedBannedId)!;
      cleanBase.intentControls = {
        "stored:int-runtime-clean": "CloseControl",
        "stored:corrupt\u0007key": "PauseControl",
      };
      heldBase.intentControls = {
        "stored:int-runtime-held": "CloseControl",
      };
      bannedBase.intentControls = {
        "stored:int-runtime-banned": "CloseControl",
      };
      legacyState.members.push({
        ...cleanBase,
        intentControls: { "stored:int-runtime-clean": "PauseControl" },
      });
      await sql`update network.network_state set state = ${legacyState}::jsonb where id = 'friendship:nyc'`;

      await runtime.unitOfWork(() => {});

      const rows = await sql<{ id: string; status: string }[]>`select id, status from network.intents
        where app_id = 'friendship' and id in ('int-runtime-clean', 'int-runtime-held', 'int-runtime-banned') order by id`;
      expect([...rows]).toEqual([
        { id: "int-runtime-banned", status: "active" },
        { id: "int-runtime-clean", status: "closed" },
        { id: "int-runtime-held", status: "closed" },
      ]);
      const [saved] = await sql<{ state: NetworkState }[]>`select state from network.network_state where id = 'friendship:nyc'`;
      expect(saved?.state.legacyIntentRowsReconciled).toBe(true);
    } finally {
      await service.close();
      await sql`delete from network.intents where app_id = 'friendship' and id in ('int-runtime-clean', 'int-runtime-held', 'int-runtime-banned')`;
    }
  });

  test("restrictive CloseControl and PauseControl on a safety-held member reconcile on the first normal save so lifting the hold never leaves the intent active", async () => {
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      notify: false,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc" }],
    });
    const heldPhone = "+12125550943";
    try {
      await service.start();
      const joinedHeld = await service.accounts.join(APPS.friendship, { e164: heldPhone, personId: null }, {
        firstName: "Taylor",
        age: 32,
        homeCity: "nyc",
        neighborhood: "Chelsea",
        interests: ["cycling"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      if (!joinedHeld.ok) throw new Error("Fixture join failed");
      const memberId = joinedHeld.membership.memberId;
      const personId = joinedHeld.membership.personId;

      const now = clock.now();
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${personId}::uuid, 'friendship', ${randomUUID()}::uuid, ${new Date(now - HOUR)})`;
      await sql`insert into network.intents (app_id, id, member_id, objective, category, status, horizon_days, created_at)
        values ('friendship', 'int-held-close', ${memberId}, 'Cycling partner', 'hobby', 'active', 60, ${new Date(now - HOUR)}),
               ('friendship', 'int-held-pause', ${memberId}, 'Bouldering partner', 'hobby', 'active', 60, ${new Date(now - HOUR)})`;

      const runtime = service.runtimes.get("friendship:nyc")!;
      await runtime.unitOfWork(() => {});

      const [prior] = await sql<{ state: NetworkState }[]>`select state from network.network_state where id = 'friendship:nyc'`;
      const legacyState = prior!.state;
      legacyState.savedAt = now;
      delete legacyState.legacyIntentRowsReconciled;
      const heldBase = legacyState.members.find(m => m.id === memberId)!;
      heldBase.intentControls = {
        "stored:int-held-close": "CloseControl",
        "stored:int-held-pause": "PauseControl",
      };
      await sql`update network.network_state set state = ${legacyState}::jsonb where id = 'friendship:nyc'`;

      await runtime.unitOfWork(() => {});

      const duringHold = await sql<{ id: string; status: string }[]>`select id, status from network.intents
        where app_id = 'friendship' and id in ('int-held-close', 'int-held-pause') order by id`;
      expect([...duringHold]).toEqual([
        { id: "int-held-close", status: "closed" },
        { id: "int-held-pause", status: "paused" },
      ]);

      await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;
      clock.advance(HOUR);
      await runtime.unitOfWork(() => {});

      const afterHoldLifted = await sql<{ id: string; status: string }[]>`select id, status from network.intents
        where app_id = 'friendship' and id in ('int-held-close', 'int-held-pause') order by id`;
      expect([...afterHoldLifted]).toEqual([
        { id: "int-held-close", status: "closed" },
        { id: "int-held-pause", status: "paused" },
      ]);

      const [savedAfterLift] = await sql<{ state: NetworkState }[]>`select state from network.network_state where id = 'friendship:nyc'`;
      expect(savedAfterLift?.state.legacyIntentRowsReconciled).toBe(true);
      expect(savedAfterLift?.state.members.find(m => m.id === memberId)?.intentControls?.["stored:int-held-close"]).toBe("CloseControl");
    } finally {
      await service.close();
      await sql`delete from network.intents where app_id = 'friendship' and id in ('int-held-close', 'int-held-pause')`;
    }
  });
});

describe("standing intent legacy reconciliation input guards (pure)", () => {
  test("reconcileLegacyIntentRows exits before issuing any SQL query when app, clock bounds, homes, state, or tokens are invalid", async () => {
    let queries = 0;
    const rejectingTx = Object.assign(
      () => {
        queries += 1;
        return Promise.reject(new Error("unexpected SQL query"));
      },
      {
        array: () => {
          queries += 1;
          throw new Error("unexpected SQL array");
        },
      },
    ) as unknown as SQL;
    const now = 1_760_000_000_000;
    const baseMember = {
      id: "member-pure-1",
      intentControls: { "stored:int-1": "CloseControl" as const },
    };

    await reconcileLegacyIntentRows(rejectingTx, "invalid-app", ["nyc"], { savedAt: now, members: [baseMember] } as unknown as NetworkState, now, new Set());
    await reconcileLegacyIntentRows(rejectingTx, "friendship", ["nyc"], { savedAt: 253_402_300_800_000, members: [baseMember] } as unknown as NetworkState, 300_000_000_000_000, new Set());
    await reconcileLegacyIntentRows(rejectingTx, "friendship", ["nyc"], { savedAt: -1, members: [baseMember] } as unknown as NetworkState, now, new Set());
    await reconcileLegacyIntentRows(rejectingTx, "friendship", ["nyc"], { savedAt: now, members: [baseMember] } as unknown as NetworkState, now - 1, new Set());
    await reconcileLegacyIntentRows(rejectingTx, "friendship", ["sf\u0000", ""], { savedAt: now, members: [baseMember] } as unknown as NetworkState, now, new Set());
    await reconcileLegacyIntentRows(rejectingTx, "friendship", ["nyc"], null as unknown as NetworkState, now, new Set());
    await reconcileLegacyIntentRows(rejectingTx, "friendship", ["nyc"], {
      savedAt: now,
      members: [
        { id: "member-pure-1", intentControls: { "stored:bad\u0000": "CloseControl", "stored:surr\ud800": "PauseControl" } },
        { id: "member-inactive", intentControls: { "stored:int-2": "CloseControl" } },
      ],
    } as unknown as NetworkState, now, new Set(["member-inactive"]));

    expect(queries).toBe(0);
  });
});
