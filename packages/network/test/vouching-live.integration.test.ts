import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { MINUTE, publicAppId, SimClock, type AppId, type MemberId } from "@thenetwork/core";
import { World, localEmbed, memberReason, resolveConfig } from "@thenetwork/engine";
import { staffUser } from "@thenetwork/platform/staff";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import type { NetworkVouchingModeSetting } from "../src/vouching-modes.ts";

describe.skipIf(!pgAvailable)("live vouching modes: 0144 FORCE RLS, all 4 modes, iMessage VOUCH / MY VOUCHES, clean meetups & abuse slashing", () => {
  const secret = "synthetic-vouching-live-turn-secret-2026-test";
  const adminToken = "vouching-live-admin-token-0123456789abcdef";
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  async function createHarness(name: string, mode?: NetworkVouchingModeSetting) {
    const url = await migratedDb(name);
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      tokens: `admin@*:${adminToken}`,
      adapter: () => new DryRunAdapter(() => {}),
      env: {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: secret,
        ...(mode !== undefined ? { NETWORK_VOUCHING_MODE: mode } : {}),
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
      ],
      devMatching: ["friendship:nyc"],
    });
    await service.start();

    let seq = 0;
    const sendTurn = async (from: string, text: string, app?: AppId) => {
      clock.advance(MINUTE);
      const input: TurnRequest = {
        messageId: `vch-${name}-${++seq}`,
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
      return res.json() as Promise<{ outcome: string; reason?: string; app?: string; memberId?: string; replies?: string[] }>;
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

    const joinFriend = (phone: string, firstName: string, age = 29) => joinApp("friendship", phone, firstName, age);

    const markIdentityVerified = async (memberId: MemberId) => {
      const at = new Date(clock.now());
      await sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friendship', true)`;
        await tx`
          insert into network.facets
            (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, revision)
          values
            ('friendship', ${`${memberId}:verify:age`}, ${memberId}, 'fact', 'Stripe Identity adult age verification passed',
             ${tx.array(["verify:age:pass"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${at}, 1),
            ('friendship', ${`${memberId}:verify:liveness`}, ${memberId}, 'fact', 'Stripe Identity selfie liveness verification passed',
             ${tx.array(["verify:liveness:pass"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${at}, 1)
          on conflict (id) do nothing`;
      });
    };

    const close = async () => {
      await service.close();
      await sql.close();
    };

    return { url, sql, clock, service, sendTurn, joinApp, joinFriend, markIdentityVerified, close };
  }

  test("0144_member_vouches enforces FORCE RLS, CHECK constraints, zero PII, and strict role grants", async () => {
    const h = await createHarness("vouch_rls", "soft_priority_vouch");
    try {
      const tables = ["member_vouch_standing", "member_vouches", "member_vouch_ledger"] as const;
      for (const tbl of tables) {
        const [rls] = await h.sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
          select relrowsecurity, relforcerowsecurity
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'platform' and c.relname = ${tbl}`;
        expect(rls, tbl).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

        // public and observatory roles have ZERO select privileges
        for (const role of ["public", "network_observatory", "network_observatory_friendship", "network_observatory_cross_app"]) {
          const [priv] = await h.sql<{ ok: boolean }[]>`
            select has_table_privilege(${role}, ${`platform.${tbl}`}, 'SELECT') as ok`;
          expect([role, tbl, priv!.ok]).toEqual([role, tbl, false]);
        }

        // network_service and platform_service never hold TRUNCATE
        for (const role of ["network_service", "platform_service"]) {
          const [trunc] = await h.sql<{ ok: boolean }[]>`
            select has_table_privilege(${role}, ${`platform.${tbl}`}, 'TRUNCATE') as ok`;
          expect([role, tbl, trunc!.ok]).toEqual([role, tbl, false]);
        }
      }

      // Ledger is append-only (no UPDATE grant) for both service roles
      for (const role of ["network_service", "platform_service"]) {
        const [upd] = await h.sql<{ ok: boolean }[]>`
          select has_table_privilege(${role}, 'platform.member_vouch_ledger', 'UPDATE') as ok`;
        expect([role, upd!.ok]).toEqual([role, false]);
      }

      const alice = await h.joinFriend("+12125550111", "Alice");
      const bob = await h.joinFriend("+12125550112", "Bob");

      // Exercise CRUD strictly under SET LOCAL ROLE network_service (FORCE RLS active)
      await h.sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', 'friendship', true)`;
        await tx`
          insert into platform.member_vouch_standing (person_id, vouch_code, is_seed_voucher, seed_allowance)
          values (${alice.person.id}::uuid, 'K7M4P9Q2', true, 5)`;
        const vouchId = randomUUID();
        await tx`
          insert into platform.member_vouches (id, voucher_person_id, vouchee_person_id, origin_app_id, status)
          values (${vouchId}::uuid, ${alice.person.id}::uuid, ${bob.person.id}::uuid, 'friendship', 'active')`;
        await tx`
          insert into platform.member_vouch_ledger (id, person_id, event_kind, delta_vouches, ref_id, reason)
          values (${randomUUID()}::uuid, ${alice.person.id}::uuid, 'vouch_issued', -1, ${`vouch:${vouchId}`}, 'rls_test')`;
        const rows = await tx<{ status: string }[]>`
          select status from platform.member_vouches where id = ${vouchId}::uuid`;
        expect(rows).toEqual([{ status: "active" }]);
      });

      // DB CHECK constraint rejects self-vouch
      await expect(h.sql`
        insert into platform.member_vouches (id, voucher_person_id, vouchee_person_id, status)
        values (${randomUUID()}::uuid, ${alice.person.id}::uuid, ${alice.person.id}::uuid, 'active')
      `).rejects.toThrow(/member_vouches_no_self_vouch/);

      // DB CHECK constraint rejects raw plaintext phone in vouchee_phone_hash
      await expect(h.sql`
        insert into platform.member_vouches (id, voucher_person_id, vouchee_phone_hash, status)
        values (${randomUUID()}::uuid, ${alice.person.id}::uuid, '+12125550199', 'active')
      `).rejects.toThrow(/check constraint/);
    } finally {
      await h.close();
    }
  });

  test("mode=off (default when unset): zero admission changes and clean VOUCH / MY VOUCHES replies", async () => {
    const h = await createHarness("vouch_off");
    try {
      expect(h.service.vouching.getMode()).toBe("off");
      expect(h.service.vouching.isEnabled()).toBe(false);
      const health = await h.service.health(h.service.runtimeFor("friendship")!);
      expect(health.vouchingPolicy).toEqual({
        mode: "off",
        enabled: false,
        recommendedLaunchMode: "soft_priority_vouch",
        config: null,
      });

      const alice = await h.joinFriend("+12125550121", "Alice");
      const friendRt = h.service.runtimeFor("friendship")!;
      expect(await friendRt.evaluateVouchAccess(alice.membership.memberId)).toBeUndefined();

      const myRes = await h.sendTurn("+12125550121", "MY VOUCHES", "friendship");
      expect(myRes.outcome).toBe("handled");
      expect(myRes.reason).toBe("member_vouch");
      expect((myRes.replies ?? []).join(" ")).toMatch(/turned off/i);

      const issueRes = await h.sendTurn("+12125550121", "VOUCH +12125550122", "friendship");
      expect(issueRes.outcome).toBe("handled");
      expect(issueRes.reason).toBe("member_vouch");
      expect((issueRes.replies ?? []).join(" ")).toMatch(/turned off/i);
    } finally {
      await h.close();
    }
  });

  test("mode=soft_priority_vouch: open join, live VOUCH (E.164, pre-signup phone hash, & short code), MY VOUCHES, priority boosts, zero PII leak, & zero conversation hijack", async () => {
    const h = await createHarness("vouch_soft", "soft_priority_vouch");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const seedPhone = "+12125550131";
      const alicePhone = "+12125550132";
      const bobPhone = "+12125550133";
      const carolPhone = "+12125550134"; // pre-signup vouch!

      const seed = await h.joinFriend(seedPhone, "Seed");
      const alice = await h.joinFriend(alicePhone, "Alice");
      const bob = await h.joinFriend(bobPhone, "Bob");
      await h.markIdentityVerified(bob.membership.memberId);

      // Staff endpoint grants seed voucher with allowance = 3
      const seedRes = await h.service.fetch(new Request("http://localhost/apps/friendship/vouching/seed", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ memberId: seed.membership.memberId, allowance: 3 }),
      }));
      expect(seedRes.status).toBe(200);

      // 1. Seed checks MY VOUCHES via live iMessage turn
      const seedStatusRes = await h.sendTurn(seedPhone, "MY VOUCHES", "friendship");
      expect(seedStatusRes.outcome).toBe("handled");
      expect(seedStatusRes.reason).toBe("member_vouch");
      const seedStatusBody = (seedStatusRes.replies ?? []).join(" ");
      expect(seedStatusBody).toMatch(/3 vouches remaining/i);
      expect(seedStatusBody).toMatch(/Active vouchees: 0/i);
      expect(seedStatusBody).toMatch(/clean meetups/i);
      expect(seedStatusBody).toMatch(/VCH-[A-Z2-9]{8}/);

      // 2. Alice checks VOUCHES to get her short code (she has 0 available before first clean meetup or being vouched)
      const aliceBefore = await h.sendTurn(alicePhone, "VOUCHES", "friendship");
      expect(aliceBefore.outcome).toBe("handled");
      const aliceBeforeBody = (aliceBefore.replies ?? []).join(" ");
      const codeMatch = aliceBeforeBody.match(/VCH-([A-Z2-9]{8})/);
      expect(codeMatch).toBeTruthy();
      const aliceShortCode = codeMatch![0];

      // 3. Seed vouches for Alice using Alice's short code!
      const vouchAlice = await h.sendTurn(seedPhone, `VOUCH ${aliceShortCode}`, "friendship");
      expect(vouchAlice.outcome).toBe("handled");
      expect(vouchAlice.reason).toBe("member_vouch");
      expect((vouchAlice.replies ?? []).join(" ")).toMatch(/Vouch recorded!.*2 vouches remaining/i);

      // Duplicate vouch rejected with safe copy
      const dupVouch = await h.sendTurn(seedPhone, `VOUCH ${alicePhone}`, "friendship");
      expect((dupVouch.replies ?? []).join(" ")).toMatch(/already vouched/i);

      // Self-vouch rejected
      const selfVouch = await h.sendTurn(seedPhone, `VOUCH ${seedPhone}`, "friendship");
      expect((selfVouch.replies ?? []).join(" ")).toMatch(/can’t vouch for yourself/i);

      // Invalid target rejected with safe guidance
      const badVouch = await h.sendTurn(seedPhone, "VOUCH +123", "friendship");
      expect((badVouch.replies ?? []).join(" ")).toMatch(/VOUCH \+1/i);

      // 4. Pre-signup vouch by E.164 phone for Carol BEFORE Carol signs up!
      const vouchCarol = await h.sendTurn(seedPhone, `VOUCH ${carolPhone}`, "friendship");
      expect(vouchCarol.outcome).toBe("handled");
      const carolReply = (vouchCarol.replies ?? []).join(" ");
      expect(carolReply).toMatch(/Vouch recorded!.*1 vouch remaining/i);
      // Reply NEVER echoes the raw phone number
      expect(carolReply).not.toContain(carolPhone);

      // Confirm ZERO plaintext phone number was stored in network.messages OR platform.member_vouches!
      const storedMessages = await h.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friendship', true)`;
        return tx<{ body: string }[]>`select body from network.messages where app_id = 'friendship'`;
      });
      expect(storedMessages.some(m => m.body.includes(carolPhone))).toBe(false);
      const pendingRows = await h.sql<{ vouchee_person_id: string | null; vouchee_phone_hash: string | null }[]>`
        select vouchee_person_id::text, vouchee_phone_hash from platform.member_vouches where vouchee_person_id is null`;
      expect(pendingRows).toHaveLength(1);
      expect(pendingRows[0]!.vouchee_phone_hash).toMatch(/^[0-9a-f]{64}$/);

      // 5. Carol joins openly -> pre-signup vouch binds automatically!
      const carol = await h.joinFriend(carolPhone, "Carol");
      const [boundRow] = await h.sql<{ vouchee_person_id: string | null }[]>`
        select vouchee_person_id::text from platform.member_vouches
        where voucher_person_id = ${seed.person.id}::uuid and vouchee_person_id = ${carol.person.id}::uuid and status = 'active'`;
      expect(boundRow?.vouchee_person_id).toBe(carol.person.id);

      // 6. Verify live runtime access & priority boosts in soft_priority_vouch:
      //    Everyone is admitted (100% open matching), with deterministic priority ordering:
      //    seed (+35) > vouched Alice/Carol (+25) > verified Bob (+5) > open newcomer (+0)
      const dan = await h.joinFriend("+12125550135", "Dan");
      const seedAccess = await friendRt.evaluateVouchAccess(seed.membership.memberId);
      const aliceAccess = friendRt.vouchAccessOf(alice.membership.memberId);
      const carolAccess = friendRt.vouchAccessOf(carol.membership.memberId);
      const bobAccess = friendRt.vouchAccessOf(bob.membership.memberId);
      const danAccess = friendRt.vouchAccessOf(dan.membership.memberId);

      expect(seedAccess).toMatchObject({ canEnterMatching: true, tier: "seed", priorityBoost: 35 });
      expect(aliceAccess).toMatchObject({ canEnterMatching: true, tier: "vouched", priorityBoost: 25 });
      expect(carolAccess).toMatchObject({ canEnterMatching: true, tier: "vouched", priorityBoost: 25 });
      expect(bobAccess).toMatchObject({ canEnterMatching: true, tier: "verified_standard", priorityBoost: 5 });
      expect(danAccess).toMatchObject({ canEnterMatching: true, tier: "open_unvouched", priorityBoost: 0 });

      // 7. Staff GET /vouching/status returns zero-PII aggregate stats
      const statusHttp = await h.service.fetch(new Request("http://localhost/apps/friendship/vouching/status", {
        headers: { authorization: `Bearer ${adminToken}` },
      }));
      expect(statusHttp.status).toBe(200);
      const statusJson = await statusHttp.json() as { ok: boolean; stats: { seedVouchers: number; activeVouches: number } };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.stats.seedVouchers).toBe(1);
      expect(statusJson.stats.activeVouches).toBe(2);

      // 8. Conversational natural-language text MUST NOT be hijacked as a member_vouch command
      const normalTurn = await h.sendTurn(alicePhone, "I'll vouch for Maya, known her 3 years", "friendship");
      expect(normalTurn.reason).not.toBe("member_vouch");
    } finally {
      await h.close();
    }
  });

  test("mode=two_tier_vouch_or_verify: gates unvouched+unverified, admits verified & vouched, and unlocks vouching after 1 clean meetup (idempotent)", async () => {
    const h = await createHarness("vouch_twotier", "two_tier_vouch_or_verify");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const verifiedPhone = "+12125550141";
      const openPhone = "+12125550142";
      const friendPhone = "+12125550143";

      const verified = await h.joinFriend(verifiedPhone, "Vera");
      const open = await h.joinFriend(openPhone, "Owen");
      const friend = await h.joinFriend(friendPhone, "Finn");
      await h.markIdentityVerified(verified.membership.memberId);

      // Refresh & check access + wrapped AppPack memberReason!
      const verifiedAccess = await friendRt.evaluateVouchAccess(verified.membership.memberId);
      const openAccess = friendRt.vouchAccessOf(open.membership.memberId);
      expect(verifiedAccess).toMatchObject({ canEnterMatching: true, tier: "verified_standard", priorityBoost: 0 });
      expect(openAccess).toMatchObject({ canEnterMatching: false, tier: "waitlisted", requiresVouch: true, requiresVerification: true });

      const snap = await friendRt.readState(n => n.packInput(h.clock.now()));
      const world = new World(snap, resolveConfig({ cities: ["nyc"] }), localEmbed, friendRt.wiring.pack!);
      expect(memberReason(world, open.membership.memberId, { category: "social", role: "peer", format: "one_to_one", timeSensitive: false }))
        .toBe("vouch_or_verify_required");

      // Before first clean meetup, verified newcomer cannot vouch yet
      const blockedVouch = await h.sendTurn(verifiedPhone, `VOUCH ${friendPhone}`, "friendship");
      expect((blockedVouch.replies ?? []).join(" ")).toMatch(/first clean meetup/i);

      // Record clean meetup with refId (second call with same refId is idempotent!)
      const m1 = await h.service.vouching.recordCleanMeetup({ personId: verified.person.id, refId: "opp:meetup-1" });
      const m1Dup = await h.service.vouching.recordCleanMeetup({ personId: verified.person.id, refId: "opp:meetup-1" });
      expect(m1).toEqual({ credited: true, cleanMeetups: 1 });
      expect(m1Dup).toEqual({ credited: false, cleanMeetups: 1 });

      // Now Vera has base (1) + earned (1) = 2 vouches!
      const statusAfter = await h.sendTurn(verifiedPhone, "MY VOUCHES", "friendship");
      expect((statusAfter.replies ?? []).join(" ")).toMatch(/2 vouches remaining/i);

      // Vera vouches for Finn -> Finn immediately unlocks vouched tier (+15 priorityBoost)!
      const vouchFinn = await h.sendTurn(verifiedPhone, `VOUCH ${friendPhone}`, "friendship");
      expect((vouchFinn.replies ?? []).join(" ")).toMatch(/Vouch recorded!.*1 vouch remaining/i);

      const finnAccess = await friendRt.evaluateVouchAccess(friend.membership.memberId);
      expect(finnAccess).toMatchObject({ canEnterMatching: true, tier: "vouched", priorityBoost: 15 });
    } finally {
      await h.close();
    }
  });

  test("mode=strict_vouch_only: waitlists even verified unvouched newcomers, admits vouched, slashes voucher & cascades on ban, suspends repeat bad voucher, and cleans up on erasure", async () => {
    const h = await createHarness("vouch_strict", "strict_vouch_only");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const seedPhone = "+12125550151";
      const verifiedPhone = "+12125550152";
      const bad1Phone = "+12125550153";
      const bad2Phone = "+12125550154";
      const downstreamPhone = "+12125550155";
      const goodPhone = "+12125550156";

      const seed = await h.joinFriend(seedPhone, "Seed");
      const verified = await h.joinFriend(verifiedPhone, "Veronica");
      const bad1 = await h.joinFriend(bad1Phone, "BadOne");
      const bad2 = await h.joinFriend(bad2Phone, "BadTwo");
      const downstream = await h.joinFriend(downstreamPhone, "Downstream");
      const good = await h.joinFriend(goodPhone, "Good");
      await h.markIdentityVerified(verified.membership.memberId);

      await h.service.vouching.grantSeedVoucher({ personId: seed.person.id, allowance: 6 });

      // In strict_vouch_only, even identity-verified Veronica is waitlisted until vouched
      const veronicaAccess = await friendRt.evaluateVouchAccess(verified.membership.memberId);
      expect(veronicaAccess).toMatchObject({ canEnterMatching: false, tier: "waitlisted", requiresVouch: true, requiresVerification: false });
      const snapBefore = await friendRt.readState(n => n.packInput(h.clock.now()));
      const worldBefore = new World(snapBefore, resolveConfig({ cities: ["nyc"] }), localEmbed, friendRt.wiring.pack!);
      expect(memberReason(worldBefore, verified.membership.memberId, { category: "social", role: "peer", format: "one_to_one", timeSensitive: false }))
        .toBe("vouch_required");

      // Seed vouches for Bad1 and Bad2; Bad1 vouches for Downstream
      expect((await h.sendTurn(seedPhone, `VOUCH ${bad1Phone}`, "friendship")).replies?.join(" ")).toMatch(/5 vouches remaining/i);
      expect((await h.sendTurn(seedPhone, `VOUCH ${bad2Phone}`, "friendship")).replies?.join(" ")).toMatch(/4 vouches remaining/i);
      expect((await h.sendTurn(bad1Phone, `VOUCH ${downstreamPhone}`, "friendship")).replies?.join(" ")).toMatch(/Vouch recorded!/i);

      // Downstream is now admitted in strict mode!
      expect(await friendRt.evaluateVouchAccess(downstream.membership.memberId)).toMatchObject({
        canEnterMatching: true,
        tier: "vouched",
      });

      // Staff bans Bad1 -> triggers automatic abuse revocation, slashes Seed (-2), cascades Downstream's vouch!
      const banResult = await h.service.ban(
        staffUser("staff-admin", [{ role: "admin", app: "*" }, { role: "safety", app: "*" }], "token"),
        friendRt,
        bad1.membership.memberId,
        "person",
        "confirmed harassment",
      );
      expect(banResult.ok).toBe(true);

      // Downstream loses strict-mode access immediately after cascade revocation
      expect(await friendRt.evaluateVouchAccess(downstream.membership.memberId)).toMatchObject({
        canEnterMatching: false,
        tier: "waitlisted",
        requiresVouch: true,
      });

      // Seed started with 6, used 2, slashed 2 -> 2 remaining!
      const seedAfter1 = await h.sendTurn(seedPhone, "MY VOUCHES", "friendship");
      expect((seedAfter1.replies ?? []).join(" ")).toMatch(/2 vouches remaining/i);

      // Second abusive vouchee Bad2 revoked via staff endpoint -> hits strict_vouch_only threshold (2) -> Seed suspended!
      const revokeRes = await h.service.fetch(new Request("http://localhost/apps/friendship/vouching/revoke-abuse", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ memberId: bad2.membership.memberId, reason: "confirmed scam" }),
      }));
      expect(revokeRes.status).toBe(200);
      const revokeBody = await revokeRes.json() as { ok: boolean; report: { suspendedVoucherIds: string[] } };
      expect(revokeBody.ok).toBe(true);
      expect(revokeBody.report.suspendedVoucherIds).toEqual([seed.person.id]);

      // Suspended seed cannot vouch anyone else and MY VOUCHES clearly reports suspension
      const suspendedTry = await h.sendTurn(seedPhone, `VOUCH ${goodPhone}`, "friendship");
      expect((suspendedTry.replies ?? []).join(" ")).toMatch(/suspended/i);
      const suspendedStatus = await h.sendTurn(seedPhone, "MY VOUCHES", "friendship");
      expect((suspendedStatus.replies ?? []).join(" ")).toMatch(/suspended.*0 vouches remaining/i);

      // Account erasure clears vouch_code cleanly
      await h.service.vouching.ensureVouchCode(good.person.id);
      await h.service.vouching.erasePerson(good.person.id);
      const [erasedStanding] = await h.sql<{ vouch_code: string | null }[]>`
        select vouch_code from platform.member_vouch_standing where person_id = ${good.person.id}::uuid`;
      expect(erasedStanding?.vouch_code).toBeNull();
    } finally {
      await h.close();
    }
  });

  test("cross-door voucher standing, open minor-signal gating, and pre-lookup voucher checks (zero code-probing oracle)", async () => {
    const h = await createHarness("vouch_cross_door", "strict_vouch_only");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const ntwrkSeedPhone = "+12125550171";
      const friendOnlyPhone = "+12125550172";
      const targetPhone = "+12125550173";
      const revokedPhone = "+12125550174";
      const bannedPhone = "+12125550175";

      // ntwrkSeed belongs ONLY to `ntwrk` (NOT `friendship`); friendOnly belongs ONLY to `friendship` (NOT `ntwrk`)
      const ntwrkSeed = await h.joinApp("ntwrk", ntwrkSeedPhone, "NtwrkSeed");
      const friendOnly = await h.joinFriend(friendOnlyPhone, "FriendOnly");
      const target = await h.joinFriend(targetPhone, "Target");
      const revoked = await h.joinFriend(revokedPhone, "Revoked");
      const banned = await h.joinFriend(bannedPhone, "Banned");

      expect(await h.service.people.getMembership(ntwrkSeed.person.id, "friendship")).toBeUndefined();
      expect(await h.service.people.getMembership(friendOnly.person.id, "ntwrk")).toBeUndefined();

      // Grant seed voucher standing + clean meetup to cross-door voucher on `ntwrk`
      await h.service.vouching.grantSeedVoucher({ personId: ntwrkSeed.person.id, allowance: 4 });
      await h.service.vouching.recordCleanMeetup({ personId: ntwrkSeed.person.id, refId: "ntwrk:meetup-1" });

      // Cross-door vouch issued on `ntwrk` admits `friendOnly` in `friendship` under strict_vouch_only
      const crossVouch = await h.sendTurn(ntwrkSeedPhone, `VOUCH ${friendOnlyPhone}`, "ntwrk");
      expect(crossVouch.outcome).toBe("handled");
      expect((crossVouch.replies ?? []).join(" ")).toMatch(/Vouch recorded!/i);

      const admittedAccess = await friendRt.evaluateVouchAccess(friendOnly.membership.memberId);
      expect(admittedAccess).toMatchObject({
        canEnterMatching: true,
        tier: "vouched",
        activeVoucherIds: [ntwrkSeed.person.id],
      });

      // Open minor signal on the cross-door voucher invalidates both their own vouching standing (buildPersonEvalContext)
      // AND their cross-door vouch in `friendship`'s evaluateSnapshotAccess!
      await h.sql`
        insert into platform.person_minor_signals (person_id, at)
        values (${ntwrkSeed.person.id}::uuid, ${new Date(h.clock.now())})`;

      const seedMinorStatus = await h.service.vouching.getStatusForPerson({ personId: ntwrkSeed.person.id });
      expect(seedMinorStatus?.allowance).toMatchObject({
        eligibleToVouch: false,
        ineligibleReason: "under_age",
        remaining: 0,
      });

      const revokedByMinorAccess = await friendRt.evaluateVouchAccess(friendOnly.membership.memberId);
      expect(revokedByMinorAccess).toMatchObject({
        canEnterMatching: false,
        tier: "waitlisted",
        requiresVouch: true,
        activeVoucherIds: [],
      });

      // Pre-lookup security ordering: underage (open minor signal), revoked, and banned accounts
      // get identical voucher-standing errors for BOTH nonexistent and existing vouch codes (zero probing oracle)
      const realCode = await h.service.vouching.ensureVouchCode(target.person.id);
      const fakeCode = "VCH-ZZZZ9999";

      const minorProbeFake = await h.service.vouching.issueVouch({
        voucherPersonId: ntwrkSeed.person.id,
        target: { kind: "code", code: fakeCode },
      });
      const minorProbeReal = await h.service.vouching.issueVouch({
        voucherPersonId: ntwrkSeed.person.id,
        target: { kind: "code", code: realCode },
      });
      expect(minorProbeFake).toMatchObject({ ok: false, error: "under_age" });
      expect(minorProbeReal).toMatchObject({ ok: false, error: "under_age" });

      // Clear minor signal -> cross-door seed voucher and vouchee recover immediately
      await h.sql`delete from platform.person_minor_signals where person_id = ${ntwrkSeed.person.id}::uuid`;
      const restoredAccess = await friendRt.evaluateVouchAccess(friendOnly.membership.memberId);
      expect(restoredAccess).toMatchObject({
        canEnterMatching: true,
        tier: "vouched",
        activeVoucherIds: [ntwrkSeed.person.id],
      });

      // Revoked voucher probing fake vs real code -> vouching_revoked for both
      await h.service.vouching.revokeForAbuse({ voucheePersonId: revoked.person.id, reason: "confirmed_abuse" });
      const revProbeFake = await h.service.vouching.issueVouch({
        voucherPersonId: revoked.person.id,
        target: { kind: "code", code: fakeCode },
      });
      const revProbeReal = await h.service.vouching.issueVouch({
        voucherPersonId: revoked.person.id,
        target: { kind: "code", code: realCode },
      });
      expect(revProbeFake).toMatchObject({ ok: false, error: "vouching_revoked" });
      expect(revProbeReal).toMatchObject({ ok: false, error: "vouching_revoked" });

      // Banned voucher probing fake vs real code -> voucher_blocked for both
      await h.service.ban(
        staffUser("staff-admin", [{ role: "admin", app: "*" }, { role: "safety", app: "*" }], "token"),
        friendRt,
        banned.membership.memberId,
        "person",
        "confirmed spam",
      );
      const banProbeFake = await h.service.vouching.issueVouch({
        voucherPersonId: banned.person.id,
        target: { kind: "code", code: fakeCode },
      });
      const banProbeReal = await h.service.vouching.issueVouch({
        voucherPersonId: banned.person.id,
        target: { kind: "code", code: realCode },
      });
      expect(banProbeFake).toMatchObject({ ok: false, error: "voucher_blocked" });
      expect(banProbeReal).toMatchObject({ ok: false, error: "voucher_blocked" });
    } finally {
      await h.close();
    }
  });

  test("account erasure clears seed privilege and earned clean-meetup credit, keeps abuse accountability, and same-number rejoin starts waitlisted until staff re-grants", async () => {
    const h = await createHarness("vouch_erasure_seed", "strict_vouch_only");
    try {
      const friendRt = h.service.runtimeFor("friendship")!;
      const seedPhone = "+12125550181";
      const targetPhone = "+12125550182";
      const badPhone = "+12125550183";
      const revokedPhone = "+12125550184";

      const seed = await h.joinFriend(seedPhone, "Seed");
      await h.joinFriend(targetPhone, "Target");
      const bad = await h.joinFriend(badPhone, "Bad");
      const revoked = await h.joinFriend(revokedPhone, "Revoked");

      await h.service.vouching.grantSeedVoucher({ personId: seed.person.id, allowance: 3 });
      await h.service.vouching.recordCleanMeetup({ personId: seed.person.id, count: 2, refId: "friendship:meetup-erasure" });
      expect(await friendRt.evaluateVouchAccess(seed.membership.memberId)).toMatchObject({
        canEnterMatching: true,
        tier: "seed",
      });

      // One abusive vouchee: seed keeps an abuse strike and slashed vouches as accountability.
      expect((await h.service.vouching.issueVouch({
        voucherPersonId: seed.person.id,
        target: { kind: "phone", e164: badPhone },
      })).ok).toBe(true);
      await h.service.vouching.revokeForAbuse({ voucheePersonId: bad.person.id, reason: "confirmed_abuse" });

      // A revoked seed voucher: revocation state is accountability, the seed grant is not.
      await h.service.vouching.grantSeedVoucher({ personId: revoked.person.id, allowance: 3 });
      await h.service.vouching.revokeForAbuse({ voucheePersonId: revoked.person.id, reason: "confirmed_abuse" });

      expect(await h.service.accounts.deleteAll({ personId: seed.person.id, e164: seedPhone })).toBe(true);
      expect(await h.service.accounts.deleteAll({ personId: revoked.person.id, e164: revokedPhone })).toBe(true);

      const [seedStanding] = await h.sql<{
        vouch_code: string | null;
        is_seed_voucher: boolean;
        seed_allowance: number | null;
        clean_meetups: number;
        abuse_strikes: number;
        slashed_vouches: number;
        vouching_revoked: boolean;
      }[]>`
        select vouch_code, is_seed_voucher, seed_allowance, clean_meetups,
               abuse_strikes, slashed_vouches, vouching_revoked
        from platform.member_vouch_standing where person_id = ${seed.person.id}::uuid`;
      expect(seedStanding).toEqual({
        vouch_code: null,
        is_seed_voucher: false,
        seed_allowance: null,
        clean_meetups: 0,
        abuse_strikes: 1,
        slashed_vouches: 2,
        vouching_revoked: false,
      });

      const [revokedStanding] = await h.sql<{
        is_seed_voucher: boolean;
        seed_allowance: number | null;
        vouching_revoked: boolean;
      }[]>`
        select is_seed_voucher, seed_allowance, vouching_revoked
        from platform.member_vouch_standing where person_id = ${revoked.person.id}::uuid`;
      expect(revokedStanding).toEqual({
        is_seed_voucher: false,
        seed_allowance: null,
        vouching_revoked: true,
      });

      // Same-number rejoin revives the tombstone person but not the erased positive grant.
      h.clock.advance(24 * 60 * MINUTE);
      const rejoined = await h.joinFriend(seedPhone, "SeedAgain");
      expect(rejoined.person.id).toBe(seed.person.id);
      expect(await friendRt.evaluateVouchAccess(rejoined.membership.memberId)).toMatchObject({
        canEnterMatching: false,
        tier: "waitlisted",
        requiresVouch: true,
        activeVoucherIds: [],
      });
      const rejoinedStatus = await h.service.vouching.getStatusForPerson({ personId: rejoined.person.id });
      expect(rejoinedStatus?.allowance).toMatchObject({ eligibleToVouch: false, remaining: 0 });
      expect(await h.service.vouching.issueVouch({
        voucherPersonId: rejoined.person.id,
        target: { kind: "phone", e164: targetPhone },
      })).toMatchObject({ ok: false, error: "voucher_not_eligible" });

      const rejoinedRevoked = await h.joinFriend(revokedPhone, "RevokedAgain");
      expect(rejoinedRevoked.person.id).toBe(revoked.person.id);
      expect(await h.service.vouching.issueVouch({
        voucherPersonId: rejoinedRevoked.person.id,
        target: { kind: "phone", e164: targetPhone },
      })).toMatchObject({ ok: false, error: "vouching_revoked" });

      // A fresh staff grant after rejoin restores seed access and issuing; retained
      // slashes still count against the new allowance (6 granted - 2 slashed - 1 used).
      await h.service.vouching.grantSeedVoucher({ personId: rejoined.person.id, allowance: 6 });
      expect(await friendRt.evaluateVouchAccess(rejoined.membership.memberId)).toMatchObject({
        canEnterMatching: true,
        tier: "seed",
      });
      expect(await h.service.vouching.issueVouch({
        voucherPersonId: rejoined.person.id,
        target: { kind: "phone", e164: targetPhone },
      })).toMatchObject({ ok: true, allowanceRemaining: 2 });
    } finally {
      await h.close();
    }
  });
});
