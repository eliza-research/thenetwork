import { describe, expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { saveParticipationControl } from "../service/participation-controls.ts";
import { NetworkService } from "../service/service.ts";

describe("saveParticipationControl romance adult-safety gate (unit)", () => {
  const now = Date.UTC(2026, 10, 16, 16);
  const owner = { app: APPS.love, memberId: "love_m1", e164: "+12125550191" };

  function makeHarness(opts: {
    minorSignal?: boolean;
    ageRecord?: { age: number | undefined; ageConflict: boolean; teenBarred: boolean };
    standing?: {
      age: number | null;
      minor_signal_at: Date | null;
      age_check_failed: boolean;
      banned: boolean;
      staff_held: boolean;
      report_held: boolean;
      quarantined: boolean;
      facet_age_failed: boolean;
    } | null;
    initialPrefs?: { categoriesOptIn: string[]; romanceOptIn: boolean };
  }) {
    let updatedPrefs: unknown = null;
    const tx = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ");
      if (q.includes("from network.members")) {
        return [{
          home_city: "nyc",
          home_area: null,
          prefs: opts.initialPrefs ?? { categoriesOptIn: [], romanceOptIn: false },
          participation_state: "normal",
          participation_window: null,
        }];
      }
      if (q.includes("set_config")) return [];
      if (q.includes("from platform.matching_ages")) {
        return opts.standing === null ? [] : [opts.standing ?? {
          age: 29,
          minor_signal_at: null,
          age_check_failed: false,
          banned: false,
          staff_held: false,
          report_held: false,
          quarantined: false,
          facet_age_failed: false,
        }];
      }
      if (q.includes("update network.members set prefs")) {
        updatedPrefs = values[0];
        return [{ id: owner.memberId }];
      }
      if (q.includes("insert into network.events")) return [];
      throw new Error(`Unexpected SQL: ${q}`);
    }) as unknown as SQL;

    const accounts: Pick<Accounts, "activeMembership" | "ageRecord" | "store"> = {
      activeMembership: async () => ({
        person: { id: "00000000-0000-4000-8000-000000000001", lowestAge: 29, deletedAt: null, createdAt: now, birth: null } as never,
        membership: { app: "love", personId: "00000000-0000-4000-8000-000000000001", memberId: owner.memberId, state: "active", review: null, firstName: "Ari", profile: { homeCity: "nyc" }, joinedAt: now, leftAt: null },
      }),
      ageRecord: async () => ({
        age: opts.ageRecord?.age ?? 29,
        maxAge: opts.ageRecord?.age ?? 29,
        birthKey: undefined,
        birthExact: false,
        ageConflict: opts.ageRecord?.ageConflict ?? false,
        teenBarred: opts.ageRecord?.teenBarred ?? false,
      }),
      store: {
        minorSignalOpen: async () => opts.minorSignal ?? false,
      } as never,
    };

    return { tx, accounts, getUpdatedPrefs: () => updatedPrefs };
  }

  test("allows eligible adult to enable romance", async () => {
    const h = makeHarness({});
    const reply = await saveParticipationControl(h.tx, h.accounts, owner, { kind: "category", category: "romance", enable: true }, ["romance"], now);
    expect(reply).toBe("Love suggestions are on for this app.");
    expect(h.getUpdatedPrefs()).toEqual({ categoriesOptIn: ["romance"], romanceOptIn: true });
  });

  test.each([
    ["ageConflict", { ageRecord: { age: 25, ageConflict: true, teenBarred: false } }],
    ["teenBarred", { ageRecord: { age: 25, ageConflict: false, teenBarred: true } }],
    ["minorSignalOpen", { minorSignal: true }],
    ["missing matching_ages row", { standing: null }],
    ["matching_ages age < 18", { standing: { age: 17, minor_signal_at: null, age_check_failed: false, banned: false, staff_held: false, report_held: false, quarantined: false, facet_age_failed: false } }],
    ["matching_ages age_check_failed", { standing: { age: 29, minor_signal_at: null, age_check_failed: true, banned: false, staff_held: false, report_held: false, quarantined: false, facet_age_failed: false } }],
    ["confirmed verify:age:fail facet", { standing: { age: 29, minor_signal_at: null, age_check_failed: false, banned: false, staff_held: false, report_held: false, quarantined: false, facet_age_failed: true } }],
    ["staff_held", { standing: { age: 29, minor_signal_at: null, age_check_failed: false, banned: false, staff_held: true, report_held: false, quarantined: false, facet_age_failed: false } }],
    ["report_held", { standing: { age: 29, minor_signal_at: null, age_check_failed: false, banned: false, staff_held: false, report_held: true, quarantined: false, facet_age_failed: false } }],
    ["safety quarantined", { standing: { age: 29, minor_signal_at: null, age_check_failed: false, banned: false, staff_held: false, report_held: false, quarantined: true, facet_age_failed: false } }],
    ["banned", { standing: { age: 29, minor_signal_at: null, age_check_failed: false, banned: true, staff_held: false, report_held: false, quarantined: false, facet_age_failed: false } }],
  ] as const)("refuses romance opt-in on %s", async (_label, cfg) => {
    const h = makeHarness(cfg);
    const reply = await saveParticipationControl(h.tx, h.accounts, owner, { kind: "category", category: "romance", enable: true }, ["romance"], now);
    expect(reply).toBe("Love suggestions are unavailable for this membership.");
    expect(h.getUpdatedPrefs()).toBeNull();
  });

  test("still allows disabling romance when member has ageConflict or failed age check", async () => {
    const h = makeHarness({
      ageRecord: { age: 25, ageConflict: true, teenBarred: false },
      initialPrefs: { categoriesOptIn: ["romance"], romanceOptIn: true },
    });
    const reply = await saveParticipationControl(h.tx, h.accounts, owner, { kind: "category", category: "romance", enable: false }, ["romance"], now);
    expect(reply).toBe("Love suggestions are off for this app.");
    expect(h.getUpdatedPrefs()).toEqual({ categoriesOptIn: [], romanceOptIn: false });
  });
});

test.skipIf(!pgAvailable)("signed romance opt-in rejects ageConflict, failed age check, staff hold, and safety quarantine", async () => {
  const url = await migratedDb("participation_romance_safety");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
  const secret = "synthetic-romance-safety-controls-fixture";
  const service = new NetworkService({
    url,
    clock,
    log: () => {},
    photoStorage: null,
    adapter: () => new DryRunAdapter(() => {}),
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "love:nyc", matchingEnabled: false }],
  });
  let seq = 0;
  const send = async (from: string, text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      app: publicAppId("love"),
      text,
      from,
      messageId: `rom-safety-${++seq}`,
      channel: "blooio",
      transport: "imessage",
      receivedAt: clock.now(),
      to: null,
    };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    return (await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }))).json();
  };
  const prefsOf = async (memberId: string) =>
    (await sql<{ prefs: { categoriesOptIn?: string[]; romanceOptIn?: boolean } }[]>`
      select prefs from network.members where app_id='love' and id=${memberId}`)[0]!.prefs;
  const joinLove = async (phone: string, name: string, age = 30) => {
    const res = await service.accounts.join(APPS.love, { e164: phone, personId: null }, {
      firstName: name,
      age,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.love.consent.text },
    });
    if (!res.ok) throw new Error(`join failed for ${name}`);
    return { memberId: res.membership.memberId, personId: res.membership.personId };
  };

  try {
    await service.start();
    const rt = service.runtimes.get("love:nyc")!;

    // 1. Clean eligible adult can toggle romance off and back on.
    const cleanPhone = "+12125550311";
    const clean = await joinLove(cleanPhone, "Ari");
    expect(await send(cleanPhone, "Turn off dating suggestions")).toMatchObject({ replies: ["Love suggestions are off for this app."] });
    expect(await prefsOf(clean.memberId)).toMatchObject({ categoriesOptIn: [], romanceOptIn: false });
    expect(await send(cleanPhone, "Turn on dating suggestions")).toMatchObject({ replies: ["Love suggestions are on for this app."] });
    expect(await prefsOf(clean.memberId)).toMatchObject({ categoriesOptIn: ["romance"], romanceOptIn: true });

    // 2. Conflicting age readings (ageConflict: true, effective age 25 >= 18) block romance opt-in,
    //    while turning romance off remains allowed.
    const conflictPhone = "+12125550312";
    const conflict = await joinLove(conflictPhone, "Bo", 30);
    await service.accounts.recordAge(conflictPhone, await service.accounts.personFor(conflictPhone), 25);
    expect(await service.accounts.ageRecord(conflictPhone, await service.accounts.personFor(conflictPhone))).toMatchObject({
      age: 25,
      ageConflict: true,
    });
    expect(await send(conflictPhone, "Turn off dating suggestions")).toMatchObject({ replies: ["Love suggestions are off for this app."] });
    expect(await send(conflictPhone, "Turn on dating suggestions")).toMatchObject({ replies: ["Love suggestions are unavailable for this membership."] });
    expect(await prefsOf(conflict.memberId)).toMatchObject({ categoriesOptIn: [], romanceOptIn: false });

    // 3. Confirmed verify:age:fail facet blocks romance opt-in.
    const failPhone = "+12125550313";
    const fail = await joinLove(failPhone, "Cy");
    expect(await send(failPhone, "Turn off dating suggestions")).toMatchObject({ replies: ["Love suggestions are off for this app."] });
    const reviewer = { id: "safety@test", roles: ["safety" as const], grants: [{ role: "safety" as const, app: "love" as const }], via: "sso" as const };
    expect(await service.verify(reviewer, rt, fail.memberId, "age", "fail", "id mismatch")).toEqual({ ok: true });
    expect(await send(failPhone, "Turn on dating suggestions")).toMatchObject({ replies: ["Love suggestions are unavailable for this membership."] });
    expect(await prefsOf(fail.memberId)).toMatchObject({ categoriesOptIn: [], romanceOptIn: false });

    // 4. Active safety quarantine blocks romance opt-in.
    const qPhone = "+12125550314";
    const quarantined = await joinLove(qPhone, "Di");
    expect(await send(qPhone, "Turn off dating suggestions")).toMatchObject({ replies: ["Love suggestions are off for this app."] });
    await sql`
      insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${quarantined.personId}, 'trust_hold', 'love', true, ${clock.now()})
    `;
    expect(await send(qPhone, "Turn on dating suggestions")).toMatchObject({ replies: ["Love suggestions are unavailable for this membership."] });
    expect(await prefsOf(quarantined.memberId)).toMatchObject({ categoriesOptIn: [], romanceOptIn: false });

    // 5. Active staff safety hold blocks romance opt-in.
    const heldPhone = "+12125550315";
    const held = await joinLove(heldPhone, "Ed");
    expect(await send(heldPhone, "Turn off dating suggestions")).toMatchObject({ replies: ["Love suggestions are off for this app."] });
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${held.personId}::uuid, 'love', gen_random_uuid(), ${new Date(clock.now())})
    `;
    expect(await send(heldPhone, "Turn on dating suggestions")).toMatchObject({ replies: ["Love suggestions are unavailable for this membership."] });
    expect(await prefsOf(held.memberId)).toMatchObject({ categoriesOptIn: [], romanceOptIn: false });
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
