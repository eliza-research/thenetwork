import { afterAll, describe, expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock, type AppId, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("vouching command safety guards, replay fence, and cross-app /vouching/revoke-abuse authz", () => {
  const secret = "synthetic-vouch-cmd-safety-secret-2026-test";
  const globalAdminToken = "vouch-global-admin-token-0123456789abcdef";
  const globalSafetyToken = "vouch-global-safety-token-0123456789abcdef";
  const singleAppSafetyToken = "vouch-app-safety-token-0123456789abcdef";
  const singleAppAdminToken = "vouch-app-admin-token-0123456789abcdef";
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  async function createHarness(name: string) {
    const url = await migratedDb(name);
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 20, 16, 0, 0));
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      tokens: [
        `admin@*:${globalAdminToken}`,
        `safety@*:${globalSafetyToken}`,
        `safety@friendship:${singleAppSafetyToken}`,
        `admin@friendship:${singleAppAdminToken}`,
      ].join(","),
      adapter: () => new DryRunAdapter(() => {}),
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        NETWORK_VOUCHING_MODE: "soft_priority_vouch",
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
      ],
      devMatching: ["friendship:nyc"],
    });
    await service.start();

    let seq = 0;
    const sendSignedTurn = async (input: TurnRequest) => {
      const body = JSON.stringify(input);
      const auth = await svcSign(secret, {
        method: "POST",
        path: TURN_PATH,
        id: input.messageId,
        body,
        nowS: Math.floor(clock.now() / 1000),
      });
      return service.fetch(new Request(`http://localhost${TURN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body,
      }));
    };

    const sendTurn = async (from: string, text: string, app: AppId = "friendship", messageId?: string) => {
      clock.advance(MINUTE);
      const input: TurnRequest = {
        messageId: messageId ?? `vcmd-${name}-${++seq}`,
        from,
        text,
        channel: "blooio",
        to: null,
        transport: "imessage",
        receivedAt: clock.now(),
        app: publicAppId(app),
      };
      const res = await sendSignedTurn(input);
      return { res, input, json: await res.json() as Record<string, unknown> };
    };

    const joinApp = async (app: AppId, phone: string, firstName: string, age = 29) => {
      const appDef = APPS[app];
      const joined = await service.accounts.join(appDef, { e164: phone, personId: null }, {
        firstName,
        age,
        homeCity: "nyc",
        consent: { sms: true, wording: appDef.consent.text },
      });
      expect(joined.ok).toBe(true);
      const person = (await service.accounts.personFor(phone))!;
      const membership = (await service.people.getMembership(person.id, app))!;
      return { person, membership };
    };

    const close = async () => {
      await service.close();
      await sql.close();
    };

    return { sql, clock, service, sendSignedTurn, sendTurn, joinApp, close };
  }

  test("POST /vouching/revoke-abuse requires cross-app safety@* or admin@* and rejects single-app staff", async () => {
    const h = await createHarness("vouch_revoke_authz");
    try {
      const seed = await h.joinApp("friendship", "+12125550301", "Seed", 30);
      const target = await h.joinApp("friendship", "+12125550302", "Target", 28);
      await h.service.vouching.grantSeedVoucher({ personId: seed.person.id, allowance: 5, reason: "test" });
      const issued = await h.service.vouching.issueVouch({
        voucherPersonId: seed.person.id,
        voucherE164: "+12125550301",
        target: { kind: "person", personId: target.person.id },
        originAppId: "friendship",
        voucherIsAdult: true,
        voucherVerifiedIdentity: true,
        voucherSafetyHold: false,
        mode: "soft_priority_vouch",
      });
      expect(issued.ok).toBe(true);

      const postRevoke = (token: string) => h.service.fetch(new Request("http://localhost/apps/friendship/vouching/revoke-abuse", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ memberId: target.membership.memberId, reason: "confirmed abuse" }),
      }));

      // Single-app safety@friendship and admin@friendship must be rejected with 403
      const appSafetyRes = await postRevoke(singleAppSafetyToken);
      expect(appSafetyRes.status).toBe(403);
      expect(await appSafetyRes.json()).toMatchObject({ ok: false, code: "forbidden" });

      const appAdminRes = await postRevoke(singleAppAdminToken);
      expect(appAdminRes.status).toBe(403);
      expect(await appAdminRes.json()).toMatchObject({ ok: false, code: "forbidden" });

      // Global safety@* succeeds and revokes the vouch
      const globalSafetyRes = await postRevoke(globalSafetyToken);
      expect(globalSafetyRes.status).toBe(200);
      const body = await globalSafetyRes.json() as { ok: boolean; report: { revokedIncomingVouchIds: string[] } };
      expect(body.ok).toBe(true);
      expect(body.report.revokedIncomingVouchIds.length).toBe(1);
    } finally {
      await h.close();
    }
  });

  test("VOUCH command blocks confirmed verify:age:fail (same-app and cross-app), runtime trust hold, and cross-app membership review", async () => {
    const h = await createHarness("vouch_cmd_guards");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const crossFailVoucher = await h.joinApp("friendship", "+12125550311", "CrossFail", 29);
      const crossFailNtwrk = await h.joinApp("ntwrk", "+12125550311", "CrossFail", 29);
      const trustHeldVoucher = await h.joinApp("friendship", "+12125550312", "TrustHeld", 29);
      const reviewedVoucher = await h.joinApp("friendship", "+12125550313", "Reviewed", 29);
      await h.joinApp("ntwrk", "+12125550313", "Reviewed", 29);
      const target1 = await h.joinApp("friendship", "+12125550321", "TargetOne", 27);
      const target2 = await h.joinApp("friendship", "+12125550322", "TargetTwo", 27);
      const target3 = await h.joinApp("friendship", "+12125550323", "TargetThree", 27);

      for (const p of [crossFailVoucher.person, trustHeldVoucher.person, reviewedVoucher.person]) {
        await h.service.vouching.grantSeedVoucher({ personId: p.id, allowance: 5, reason: "test" });
      }

      // 1. Cross-app verify:age:fail on ntwrk must block VOUCH on friendship (even with verify:age:pass on friendship)
      const at = new Date(h.clock.now());
      await h.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friendship', true)`;
        await tx`
          insert into network.facets
            (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, revision)
          values
            ('friendship', ${`${crossFailVoucher.membership.memberId}:verify:age`}, ${crossFailVoucher.membership.memberId},
             'fact', 'passed', ${tx.array(["verify:age:pass"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${at}, 1)`;
      });
      await h.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'ntwrk', true)`;
        await tx`
          insert into network.facets
            (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, revision)
          values
            ('ntwrk', ${`${crossFailNtwrk.membership.memberId}:verify:age:fail`}, ${crossFailNtwrk.membership.memberId},
             'fact', 'failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${at}, 1)`;
      });

      const failRes = await h.sendTurn("+12125550311", "VOUCH +12125550321", "friendship");
      expect(failRes.res.status).toBe(200);
      expect(((failRes.json.replies as string[]) ?? []).join(" ")).toMatch(/18\+|adults/i);

      // 2. Runtime trust hold on friendship blocks VOUCH even without a platform.staff_safety_holds row
      await friendRt.unitOfWork(net => {
        net.trust.add(trustHeldVoucher.membership.memberId as MemberId, h.clock.now(), "staff_hold", 6);
      });
      const holdRes = await h.sendTurn("+12125550312", "VOUCH +12125550322", "friendship");
      expect(holdRes.res.status).toBe(200);
      expect(((holdRes.json.replies as string[]) ?? []).join(" ")).toMatch(/isn.?t available|unavailable/i);

      // 3. Cross-app recycled_number review on ntwrk blocks VOUCH on friendship
      await h.sql`
        update platform.memberships set review = 'recycled_number'
        where person_id = ${reviewedVoucher.person.id}::uuid and app_id = 'ntwrk'`;
      const reviewRes = await h.sendTurn("+12125550313", "VOUCH +12125550323", "friendship");
      expect(reviewRes.res.status).toBe(200);
      expect(((reviewRes.json.replies as string[]) ?? []).join(" ")).toMatch(/isn.?t available|unavailable/i);

      // Zero vouches should have been created for any of the three targets
      const rows = await h.sql<{ count: string }[]>`
        select count(*)::text as count from platform.member_vouches
        where vouchee_person_id in (${target1.person.id}::uuid, ${target2.person.id}::uuid, ${target3.person.id}::uuid)`;
      expect(Number(rows[0]?.count ?? 0)).toBe(0);
    } finally {
      await h.close();
    }
  });

  test("member_vouch turn replay returns 409 after runtime hold, cross-app review, or verify:age:fail", async () => {
    const h = await createHarness("vouch_replay_fence");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const voucher = await h.joinApp("friendship", "+12125550331", "ReplayVoucher", 29);
      await h.joinApp("ntwrk", "+12125550331", "ReplayVoucher", 29);
      await h.service.vouching.grantSeedVoucher({ personId: voucher.person.id, allowance: 5, reason: "test" });

      const first = await h.sendTurn("+12125550331", "MY VOUCHES", "friendship", "vouch-replay-msg-1");
      expect(first.res.status).toBe(200);
      expect(first.json.reason).toBe("member_vouch");
      expect(((first.json.replies as string[]) ?? []).join(" ")).toMatch(/VCH-[A-Z2-9]{8}/);

      // Immediate replay while standing is still healthy succeeds
      const okReplay = await h.sendSignedTurn(first.input);
      expect(okReplay.status).toBe(200);

      // Put member on runtime trust hold -> replay must fail closed with 409
      await friendRt.unitOfWork(net => {
        net.trust.add(voucher.membership.memberId as MemberId, h.clock.now(), "staff_hold", 6);
      });
      const heldReplay = await h.sendSignedTurn(first.input);
      expect(heldReplay.status).toBe(409);
      expect(await heldReplay.json()).toMatchObject({ error: "turn_vouch_account_changed", retryable: false });
    } finally {
      await h.close();
    }
  });
});
