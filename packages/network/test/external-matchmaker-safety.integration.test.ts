import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { HOUR, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";
import type { SparseMemberSourcingRequest } from "../service/external-matchmaker-runner.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);
const STRONG_KEY = "k".repeat(40);
const hasPg = pgAvailable;

describe.skipIf(!hasPg)("runExternalMatchmakerTick safety, child-safety, opt-out and eligibility guards", () => {
  let dbUrl = "";
  let sql: SQL;
  const openServices: NetworkService[] = [];

  beforeAll(async () => {
    dbUrl = await migratedDb("ext_mm_safety");
    sql = new SQL(dbUrl);
  }, 60_000);

  afterEach(async () => {
    while (openServices.length > 0) {
      await openServices.pop()!.close().catch(() => {});
    }
  });

  afterAll(async () => {
    if (sql) await sql.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  async function seedMember(opts: {
    app: "love" | "friendship";
    id: string;
    name: string;
    age: number;
    e164: string;
    participationState?: "normal" | "paused";
    prefs?: Record<string, unknown>;
    minorSignal?: boolean;
    staffHold?: boolean;
    quarantine?: boolean;
    banned?: boolean;
    verifyAgeFail?: boolean;
    ageCarryover?: boolean;
    smsOptOut?: boolean;
    phoneHold?: boolean;
    membershipReview?: boolean;
    ageConflict?: boolean;
  }): Promise<string> {
    const personId = randomUUID();
    const joinedAt = new Date(START_MS - 36 * HOUR);
    const phoneHash = `hash:${opts.e164}`;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.app_id', ${opts.app}, true), set_config('app.current_app', ${opts.app}, true)`;
      await tx`
        insert into platform.people (id, lowest_age, phone_hash, birth_lower, birth_upper, birth_youngest)
        values (
          ${personId}::uuid,
          ${opts.age},
          ${phoneHash},
          ${opts.ageConflict ? 19980101 : null},
          ${opts.ageConflict ? 19950101 : null},
          ${opts.ageConflict ? 19980101 : null}
        )
      `;
      await tx`
        insert into platform.phone_identities (e164, person_id, verified_at, method, hold)
        values (${opts.e164}, ${personId}::uuid, ${joinedAt}, 'otp_sms', ${opts.phoneHold ? "recycled_number" : null})
      `;
      await tx`
        insert into platform.memberships (app_id, person_id, member_id, state, review, first_name, joined_at)
        values (${opts.app}, ${personId}::uuid, ${opts.id}, 'active', ${opts.membershipReview ? "recycled_number" : null}, ${opts.name}, ${joinedAt})
      `;
      await tx`
        insert into network.members (app_id, id, person_id, name, home_city, home_area, account_status, age, participation_state, prefs, joined_at)
        values (${opts.app}, ${opts.id}, ${personId}::uuid, ${opts.name}, 'nyc', 'SoHo', 'active', ${opts.age}, ${opts.participationState ?? "normal"}, ${tx.json((opts.prefs ?? {}) as any)}, ${joinedAt})
      `;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values (${opts.app}, ${`${opts.id}:interest:coffee`}, ${opts.id}, 'interest', 'coffee', ${tx.array(["coffee"], "TEXT")}, 'shareable', 'said', 'chat', 0.9, 'confirmed', ${joinedAt})
      `;
      if (opts.minorSignal) {
        await tx`insert into platform.person_minor_signals (person_id, at) values (${personId}::uuid, ${joinedAt})`;
      }
      if (opts.staffHold) {
        await tx`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at) values (${personId}::uuid, ${opts.app}, ${randomUUID()}::uuid, ${joinedAt})`;
      }
      if (opts.quarantine) {
        await tx`
          insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
          values (${personId}, 'safety_review', ${opts.app}, true, ${START_MS})
        `;
      }
      if (opts.banned) {
        await tx`
          insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
          values (${`ban:${opts.id}`}, 'person', ${personId}::uuid, ${phoneHash}, 'abuse', 'staff', ${joinedAt})
        `;
      }
      if (opts.verifyAgeFail) {
        await tx`
          insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
          values (${opts.app}, ${`${opts.id}:verify:age:fail`}, ${opts.id}, 'fact', 'age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${joinedAt})
        `;
      }
      if (opts.ageCarryover) {
        await tx`insert into platform.age_check_carryovers (person_id, app_id) values (${personId}::uuid, ${opts.app})`;
      }
      if (opts.smsOptOut) {
        await tx`
          insert into platform.consent_events (e164, app_id, state, source, at)
          values (${opts.e164}, ${opts.app}, 'opted_out', 'sms_stop', ${joinedAt})
        `;
      }
    });
    return personId;
  }

  test("filters minors, safety-held, quarantined, banned, age-failed, paused, onlyWhenAsked, opted-out and trust-held members across explicit requests, open tickets, and sparse city scans", async () => {
    const clock = new SimClock(START_MS);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      instance: "ext-mm-safety-test",
      photoStorage: null,
      notify: false,
      log: () => {},
      env: {
        PLATFORM_ENV: "dev",
        PLATFORM_HASH_KEY: STRONG_KEY,
        NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
      },
      networks: [
        { id: "love:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: false },
      ],
    });
    openServices.push(svc);
    await svc.start();

    // Seed love:nyc cohort (1 eligible adult + 9 ineligible members)
    await seedMember({ app: "love", id: "love-ok", name: "Alice", age: 29, e164: "+12125550101" });
    await seedMember({ app: "love", id: "love-minor", name: "Teen", age: 16, e164: "+12125550102" });
    await seedMember({ app: "love", id: "love-held", name: "Held", age: 30, e164: "+12125550103", staffHold: true });
    await seedMember({ app: "love", id: "love-quar", name: "Quar", age: 31, e164: "+12125550104", quarantine: true });
    await seedMember({ app: "love", id: "love-msig", name: "Msig", age: 28, e164: "+12125550105", minorSignal: true });
    await seedMember({ app: "love", id: "love-agefail", name: "AgeFail", age: 27, e164: "+12125550106", verifyAgeFail: true });
    await seedMember({ app: "love", id: "love-smsout", name: "SmsOut", age: 26, e164: "+12125550107", smsOptOut: true });
    await seedMember({ app: "love", id: "love-paused", name: "Paused", age: 32, e164: "+12125550108", participationState: "paused" });
    await seedMember({ app: "love", id: "love-owa", name: "Owa", age: 33, e164: "+12125550109", prefs: { onlyWhenAsked: true } });
    await seedMember({ app: "love", id: "love-trust", name: "Trust", age: 34, e164: "+12125550110" });
    const loveRt = svc.runtimeFor("love", "nyc")!;
    await loveRt.unitOfWork((net) => {
      net.trust.add("love-trust" as MemberId, START_MS, "staff_hold", 10);
    });

    // Seed friendship:nyc cohort (1 eligible adult + 7 ineligible adults that would distort externalDefaultMinInNetwork >= 5)
    await seedMember({ app: "friendship", id: "fr-ok", name: "Maya", age: 28, e164: "+12125550201" });
    await seedMember({ app: "friendship", id: "fr-banned", name: "Ban", age: 28, e164: "+12125550202", banned: true });
    await seedMember({ app: "friendship", id: "fr-held", name: "Hold", age: 28, e164: "+12125550203", staffHold: true });
    await seedMember({ app: "friendship", id: "fr-msig", name: "Msig", age: 28, e164: "+12125550204", minorSignal: true });
    await seedMember({ app: "friendship", id: "fr-paused", name: "Pause", age: 28, e164: "+12125550205", participationState: "paused" });
    await seedMember({ app: "friendship", id: "fr-owa", name: "Owa", age: 28, e164: "+12125550206", prefs: { onlyWhenAsked: true } });
    await seedMember({ app: "friendship", id: "fr-review", name: "Rev", age: 28, e164: "+12125550207", membershipReview: true });
    await seedMember({ app: "friendship", id: "fr-carryover", name: "Carry", age: 28, e164: "+12125550208", ageCarryover: true });
    await seedMember({ app: "friendship", id: "fr-conflict", name: "Conf", age: 28, e164: "+12125550209", ageConflict: true });
    await seedMember({ app: "friendship", id: "fr-phhold", name: "PhHold", age: 28, e164: "+12125550210", phoneHold: true });

    // Capture exact requests forwarded to ExternalMatchmakerRunner.runTick
    const captured: SparseMemberSourcingRequest[][] = [];
    const origRunTick = svc.externalMatchmaker.runTick.bind(svc.externalMatchmaker);
    svc.externalMatchmaker.runTick = async (tickOpts) => {
      captured.push([...(tickOpts.requests ?? [])]);
      return origRunTick({ ...tickOpts, requests: [] });
    };

    // 1. Explicit opts.requests branch (including mismatched city filter and authoritative member name)
    const allLoveIds = ["love-ok", "love-minor", "love-held", "love-quar", "love-msig", "love-agefail", "love-smsout", "love-paused", "love-owa", "love-trust"];
    await svc.runExternalMatchmakerTick({
      force: true,
      requests: [
        ...allLoveIds.map((id) => ({
          appId: "love" as const,
          city: "nyc" as const,
          memberId: id as MemberId,
          memberAge: 29,
          memberFirstName: "SpoofedName",
        })),
        {
          appId: "love" as const,
          city: "sf" as const,
          memberId: "love-ok" as MemberId,
          memberAge: 29,
        },
      ],
    });
    expect(captured[0]!.map((r) => ({ id: r.memberId, name: r.memberFirstName }))).toEqual([
      { id: "love-ok", name: "Alice" },
    ]);

    // 2. Open sourcing tickets branch (seed member_sparse tickets including minor, held, quarantine, sms-opt-out)
    const [personaRow] = await sql<{ id: string }[]>`
      select id from platform.matchmaker_personas where city = 'nyc' order by id asc limit 1
    `;
    const assignedPersonaId = personaRow!.id;
    for (const memberId of ["love-ok", "love-minor", "love-held", "love-quar", "love-smsout"]) {
      await svc.meetup.upsertSourcingTicket("love", {
        id: `tkt:${memberId}`,
        city: "nyc",
        memberId,
        assignedPersonaId,
        state: "member_sparse",
        nowMs: START_MS - HOUR,
      });
    }
    await svc.runExternalMatchmakerTick({ force: true, appIds: ["love"], cities: ["nyc"] });
    expect(captured[1]!.map((r) => r.memberId)).toEqual(["love-ok"]);

    // 3. Sparse adult city scan branch: 1 eligible adult + 9 ineligible must NOT trip >= 5 threshold, and only fr-ok is sourced
    await svc.runExternalMatchmakerTick({ force: true, appIds: ["friendship"], cities: ["nyc"] });
    expect(captured[2]!.map((r) => r.memberId)).toEqual(["fr-ok"]);
  }, 30_000);
});
