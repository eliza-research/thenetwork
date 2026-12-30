import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("unknown age fails closed during cross-app profile sync and provisioning (Postgres)", () => {
  const secret = "synthetic-unknown-age-sync-secret-2026";
  const clock = new SimClock(Date.UTC(2026, 11, 11, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;

  const sendTurn = async (from: string, text: string, app?: AppId) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      messageId: `uas-${++seq}`,
      from,
      text,
      channel: "blooio",
      to: null,
      transport: "imessage",
      receivedAt: clock.now(),
      ...(app ? { app: publicAppId(app) } : {}),
    };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body,
    }));
    expect(res.status).toBe(200);
    return res.json() as Promise<{ outcome: string; reason?: string; app?: string; replies?: string[] }>;
  };

  const clearRecordedAge = async (personId: string, phone: string) => {
    await sql`
      update platform.people
      set lowest_age = null, birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null
      where id = ${personId}::uuid`;
    await sql`delete from platform.age_floor where phone_hash = ${service.accounts.phoneHash(phone)}`;
    await sql`delete from platform.signup_eligibility where person_id = ${personId}::uuid`;
    const refreshed = await service.people.getPerson(personId);
    expect(await service.accounts.lowestAge(phone, refreshed)).toBeUndefined();
  };

  beforeAll(async () => {
    url = await migratedDb("unknown_age_sync_fail_closed");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
      ],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  test("submitProfile and onFactsAccepted fail closed when person age is unknown (NULL) or person is deleted", async () => {
    const phone = "+12125550195";
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Alex, 28, New York");
    await sendTurn(phone, "join slop.date");
    await sendTurn(phone, "YES");

    const person = (await service.accounts.personFor(phone))!;
    const friendM = (await service.people.getMembership(person.id, "friendship"))!;
    const loveM = (await service.people.getMembership(person.id, "love"))!;
    expect(friendM.state).toBe("active");
    expect(loveM.state).toBe("active");

    await clearRecordedAge(person.id, phone);

    // Updating profile on love with an adult-only tag (`interest:crypto`, teenAllowed=false) must NOT propagate to friendship!
    const res = await service.submitProfile(person.id, "love", phone, "Interested in crypto protocols", {
      extras: { tags: ["crypto"] },
    });
    expect(res).toBe("accepted");

    const friendTags = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM.memberId} and tag_id = 'interest:crypto'`;
    expect(friendTags).toHaveLength(0);

    // Seed an accepted interest:crypto tag directly on love and trigger connectedSources.onFactsAccepted:
    // unknown age must still fail closed and not sync interest:crypto to friendship.
    await sql`
      insert into network.entity_tags (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
      values ('love', ${loveM.memberId}, 'member', ${loveM.memberId}, 'interest:crypto', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 1000, true, now(), now())
      on conflict do nothing`;

    const onFactsAccepted = (service as unknown as {
      connectedSources: { onFactsAccepted?: (personId: string, sourceApp: AppId) => Promise<void> };
    }).connectedSources.onFactsAccepted;
    expect(onFactsAccepted).toBeTypeOf("function");
    await onFactsAccepted!(person.id, "love");

    const friendTagsAfterHook = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM.memberId} and tag_id = 'interest:crypto'`;
    expect(friendTagsAfterHook).toHaveLength(0);

    // Soft-deleted person must be skipped completely by onFactsAccepted (even for teen-allowed tags like hiking).
    await sql`update platform.people set lowest_age = 28, deleted_at = now() where id = ${person.id}::uuid`;
    await sql`
      insert into network.entity_tags (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
      values ('love', ${loveM.memberId}, 'member', ${loveM.memberId}, 'interest:hiking', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 1000, true, now(), now())
      on conflict do nothing`;
    await onFactsAccepted!(person.id, "love");

    const friendHikingAfterDelete = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM.memberId} and tag_id = 'interest:hiking'`;
    expect(friendHikingAfterDelete).toHaveLength(0);
  });

  test("manageMemberDomains does not fabricate age=18 when provisioning with unknown age", async () => {
    const phone = "+12125550196";
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Jordan, 27, New York");
    const person = (await service.accounts.personFor(phone))!;

    await clearRecordedAge(person.id, phone);

    await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "friendship",
      source: "api",
      enable: ["career"],
    });

    const fabricated = await sql<{ id: string; age: number | null }[]>`
      select id, age from network.members where app_id = 'career' and person_id = ${person.id}::uuid`;
    expect(fabricated).toHaveLength(0);
  });

  test("submitProfile and onFactsAccepted clamp to minor when an open minor signal exists despite recorded adult age", async () => {
    const phone = "+12125550197";
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Taylor, 28, New York");
    await sendTurn(phone, "join slop.date");
    await sendTurn(phone, "YES");

    const person = (await service.accounts.personFor(phone))!;
    const friendM = (await service.people.getMembership(person.id, "friendship"))!;
    const loveM = (await service.people.getMembership(person.id, "love"))!;
    expect(friendM.state).toBe("active");
    expect(loveM.state).toBe("active");

    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${person.id}::uuid, ${new Date(clock.now())}::timestamptz)
      on conflict do nothing`;

    const res = await service.submitProfile(person.id, "love", phone, "Interested in crypto protocols", {
      extras: { tags: ["crypto"] },
    });
    expect(res).toBe("accepted");

    const friendTagsAfterSubmit = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM.memberId} and tag_id = 'interest:crypto'`;
    expect(friendTagsAfterSubmit).toHaveLength(0);

    await sql`
      insert into network.entity_tags (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
      values ('love', ${loveM.memberId}, 'member', ${loveM.memberId}, 'interest:crypto', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 1000, true, now(), now())
      on conflict do nothing`;

    const onFactsAccepted = (service as unknown as {
      connectedSources: { onFactsAccepted?: (personId: string, sourceApp: AppId) => Promise<void> };
    }).connectedSources.onFactsAccepted;
    await onFactsAccepted!(person.id, "love");

    const friendTagsAfterFacts = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM.memberId} and tag_id = 'interest:crypto'`;
    expect(friendTagsAfterFacts).toHaveLength(0);

    // Clear the minor signal and lower only the phone age floor below 18 while keeping person.lowest_age = 28:
    // onFactsAccepted must use effective age (including phone age floor), not raw person.lowestAge.
    await sql`delete from platform.person_minor_signals where person_id = ${person.id}::uuid`;
    await sql`
      update platform.people
      set lowest_age = 28, birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null, birth_first_exact = null
      where id = ${person.id}::uuid`;
    await sql`
      update platform.age_floor
      set lowest_age = 16, birth_lower = null, birth_upper = null, birth_youngest = null, birth_first_exact = null
      where phone_hash = (select phone_hash from platform.people where id = ${person.id}::uuid)`;
    await onFactsAccepted!(person.id, "love");

    const friendTagsAfterFloor = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM.memberId} and tag_id = 'interest:crypto'`;
    expect(friendTagsAfterFloor).toHaveLength(0);
  });

  test("manageMemberDomains friendship provisioning clamps to minor under an open minor signal", async () => {
    const phone = "+12125550198";
    await sendTurn(phone, "join slop.date");
    await sendTurn(phone, "Casey, 28, New York");

    const person = (await service.accounts.personFor(phone))!;
    const loveM = (await service.people.getMembership(person.id, "love"))!;
    expect(loveM.state).toBe("active");

    await sql`
      insert into network.entity_tags (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
      values ('love', ${loveM.memberId}, 'member', ${loveM.memberId}, 'interest:crypto', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 1000, true, now(), now())
      on conflict do nothing`;
    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${person.id}::uuid, ${new Date(clock.now())}::timestamptz)
      on conflict do nothing`;

    await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "love",
      source: "api",
      enable: ["friendship"],
    });

    const friendM = await service.people.getMembership(person.id, "friendship");
    expect(friendM?.state).toBe("active");

    const friendRow = await sql<{ id: string; prefs: { romanceOptIn?: boolean } }[]>`
      select id, prefs from network.members where app_id = 'friendship' and person_id = ${person.id}::uuid`;
    expect(friendRow).toHaveLength(1);
    expect(friendRow[0]!.prefs?.romanceOptIn).toBe(false);

    const leakedTags = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'friendship' and member_id = ${friendM!.memberId} and tag_id = 'interest:crypto'`;
    expect(leakedTags).toHaveLength(0);
  });
});
