import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, MINUTE, publicAppId, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("ShowOwnProfile filters and /reliability/clear strict validation (Postgres)", () => {
  const secret = "synthetic-profile-read-rel-clear-secret-2026";
  const adminToken = "synthetic-admin-token-profile-rel-clear-2026";
  const clock = new SimClock(Date.UTC(2026, 11, 15, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;

  const sendTurn = async (from: string, text: string, app?: AppId) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      messageId: `prrc-${++seq}`,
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

  beforeAll(async () => {
    url = await migratedDb("profile_read_rel_clear");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      tokens: `admin@friendship:${adminToken},admin@ntwrk:${adminToken}`,
      adapter: () => new DryRunAdapter(() => {}),
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
      ],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  test("ShowOwnProfile omits avoids/unconfirmed tags, expired facets, and past-horizon intents", async () => {
    const phone = "+12125550198";
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Taylor, 30, New York");
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "friendship"))!;
    const mid = membership.memberId;
    const now = clock.now();

    // Seed confirmed 'has' tag, an 'avoids' tag, and an unconfirmed inferred tag.
    await sql`
      insert into network.entity_tags (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
      values
        ('friendship', ${mid}, 'member', ${mid}, 'interest:hiking', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 1000, true, ${new Date(now)}, ${new Date(now)}),
        ('friendship', ${mid}, 'member', ${mid}, 'interest:chess', 'interest', 'avoids', 'soft', 'shareable', 'explicit_user', 1000, true, ${new Date(now)}, ${new Date(now)}),
        ('friendship', ${mid}, 'member', ${mid}, 'interest:ceramics', 'interest', 'has', 'soft', 'shareable', 'explicit_user', 700, false, ${new Date(now)}, ${new Date(now)})`;

    // Seed an active boundary and an expired boundary facet.
    await sql`
      insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, valid_to, observed_at)
      values
        ('friendship', ${`${mid}:b-live`}, ${mid}, 'boundary', 'no_loud_bars', array['no_loud_bars'], 'agent_private', 'said', 'chat', 'confirmed', 1, ${new Date(now - DAY)}, null, ${new Date(now)}),
        ('friendship', ${`${mid}:b-expired`}, ${mid}, 'boundary', 'expired_old_rule', array['expired_old_rule'], 'agent_private', 'said', 'chat', 'confirmed', 1, ${new Date(now - 10 * DAY)}, ${new Date(now - DAY)}, ${new Date(now - 5 * DAY)})`;

    // Seed a live intent and a past-horizon intent.
    await sql`
      insert into network.intents (app_id, id, member_id, objective, category, horizon_days, status, created_at)
      values
        ('friendship', ${`${mid}:i-live`}, ${mid}, 'Weekend coffee walk', 'social', 30, 'active', ${new Date(now - 2 * DAY)}),
        ('friendship', ${`${mid}:i-expired`}, ${mid}, 'Old expired trip', 'social', 7, 'active', ${new Date(now - 20 * DAY)})`;

    const res = await sendTurn(phone, "SHOW MY PROFILE", "friendship");
    const body = (res.replies ?? []).join("\n");
    expect(body).toContain("hiking");
    expect(body).not.toContain("chess");
    expect(body).not.toContain("ceramics");
    expect(body).toContain("no loud bars");
    expect(body).not.toContain("expired_old_rule");
    expect(body).not.toContain("expired old rule");
    expect(body).toContain("Weekend coffee walk");
    expect(body).not.toContain("Old expired trip");
  });

  test("POST /reliability/clear rejects invalid mode, reduceBy, and notifyMember with HTTP 400", async () => {
    const phone = "+12125550199";
    await sendTurn(phone, "join friends");
    await sendTurn(phone, "Morgan, 31, New York");
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, "friendship"))!;
    const memberId = membership.memberId;

    const postClear = (payload: Record<string, unknown>) =>
      service.fetch(new Request("http://localhost/apps/friendship/reliability/clear", {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }));

    const badMode = await postClear({ memberId, mode: "reduce_strike", note: "typo in mode should be rejected" });
    expect(badMode.status).toBe(400);
    expect(await badMode.json()).toMatchObject({ ok: false, error: "invalid_mode" });

    const badReduceZero = await postClear({ memberId, mode: "reduce_strikes", reduceBy: 0, note: "zero reduceBy invalid" });
    expect(badReduceZero.status).toBe(400);
    expect(await badReduceZero.json()).toMatchObject({ ok: false, error: "invalid_reduce_by" });

    const badReduceStr = await postClear({ memberId, mode: "reduce_strikes", reduceBy: "2", note: "string reduceBy invalid" });
    expect(badReduceStr.status).toBe(400);
    expect(await badReduceStr.json()).toMatchObject({ ok: false, error: "invalid_reduce_by" });

    const badNotify = await postClear({ memberId, mode: "clear_all", notifyMember: "false", note: "string bool invalid" });
    expect(badNotify.status).toBe(400);
    expect(await badNotify.json()).toMatchObject({ ok: false, error: "invalid_notify_member" });

    // Valid request still succeeds.
    const valid = await postClear({ memberId, mode: "clear_all", notifyMember: false, note: "Valid staff reliability clear" });
    expect(valid.status).toBe(200);
  });
});
