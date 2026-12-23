import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { newMemberInvitation, storeMemberInvitation } from "../../platform/src/invite-links.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { memberInvitationLink } from "../src/invitation.ts";

const START = Date.UTC(2026, 11, 15, 16, 0, 0);
const LINE = "+12125550190";
const TURN_SECRET = "turn-secret-invitation-safety-guards-0123456789";
const HASH_KEY = "hash-key-invitation-safety-guards-0123456789abcdef";

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  async send(e164: string) {
    const code = String(100000 + this.codes.size * 7919);
    this.codes.set(e164, code);
    return { code };
  }
}

let phoneSeq = 0;
const nextPhone = () => `+1212555${String(7000 + ++phoneSeq).padStart(4, "0")}`;

describe.skipIf(!pgAvailable)("invitation safety, carryover, suppression, and age guards", () => {
  let url: string;
  let sql: SQL;
  const open: NetworkService[] = [];

  beforeAll(async () => {
    url = await migratedDb("invitation_safety_guards");
    sql = new SQL({ url, max: 2 });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled(open.map(s => s.close()));
    await sql?.close();
    if (url) await dropDb(url, { force: false });
  });

  async function bootService(appOverrides?: { ntwrkMinJoinAge?: number }) {
    const clock = new SimClock(START);
    const sent: SendRequest[] = [];
    const otp = new FakeOtp();
    const s = new NetworkService({
      url,
      clock,
      instance: "inv_guard",
      log: () => {},
      env: { PLATFORM_ENV: "dev", PLATFORM_HASH_KEY: HASH_KEY, SERVICE_TURN_SECRET: TURN_SECRET, NETWORK_QUIET_PROACTIVE: "0" },
      networks: [{ id: "ntwrk:nyc" }, { id: "friendship:nyc" }],
      apps: appOverrides?.ntwrkMinJoinAge
        ? { ...APPS, ntwrk: { ...APPS.ntwrk, minJoinAge: appOverrides.ntwrkMinJoinAge } }
        : undefined,
      tokens: "admin:adm-tok,safety:saf-tok",
      network: { seed: 1 },
      publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
      adapter: (_net, rt) =>
        new BlooioAdapter({
          app: rt.app.id,
          from: LINE,
          clock,
          log: () => {},
          provider: {
            kind: "sim",
            async send(request) {
              sent.push(request);
              return { providerMessageId: `inv-guard-${sent.length}`, status: "sent", acceptedAt: clock.now() };
            },
          },
        }),
    });
    open.push(s);
    await s.start();
    return { s, clock, sent, otp };
  }

  async function joinAdult(s: NetworkService, app: AppId, firstName: string) {
    const e164 = nextPhone();
    const invited = await s.accounts.invite(APPS[app], e164);
    if (!invited) throw new Error("Failed to invite fixture member");
    const joined = await s.accounts.join(
      APPS[app],
      { e164, personId: invited.personId },
      { firstName, age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS[app].consent.text } },
    );
    if (!joined.ok) throw new Error(`Join failed: ${joined.error}`);
    return { e164, personId: joined.membership.personId, memberId: joined.membership.memberId };
  }

  async function sendTurn(s: NetworkService, clock: SimClock, input: TurnRequest) {
    const body = JSON.stringify(input);
    const sig = await svcSign(TURN_SECRET, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return s.fetch(
      new Request(`http://service${TURN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sig },
        body,
      }),
    );
  }

  async function issueStoredInvite(s: NetworkService, app: AppId, inviterMemberId: string, now: number) {
    const rt = s.runtimeFor(app)!;
    const { token, tokenHash } = newMemberInvitation(HASH_KEY, app);
    const link = memberInvitationLink(APPS[app], token);
    await rt.scoped(tx =>
      storeMemberInvitation(tx, app, { tokenHash, inviterMemberId }, "friend", now),
    );
    return { token, tokenHash, link };
  }

  test("invitationOwner blocks staff safety hold, quarantine, minor signal, report/age carryovers, verify:age:fail, and age conflict", async () => {
    const { s, clock } = await bootService();
    const rt = s.runtimeFor("ntwrk")!;

    const scenarios: {
      name: string;
      corrupt: (m: { e164: string; personId: string; memberId: string }) => Promise<void>;
    }[] = [
      {
        name: "staff_safety_hold",
        corrupt: async m => {
          await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
            values (${m.personId}::uuid, 'ntwrk', gen_random_uuid(), ${new Date(clock.now())})`;
        },
      },
      {
        name: "safety_quarantine",
        corrupt: async m => {
          await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, origin_ref, active, created_at)
            values (${m.personId}, 'quarantined', 'ntwrk', ${`q-${m.memberId}`}, true, ${clock.now()})`;
        },
      },
      {
        name: "minor_signal_open",
        corrupt: async m => {
          await sql`insert into platform.person_minor_signals (person_id, at)
            values (${m.personId}::uuid, ${new Date(clock.now())})`;
        },
      },
      {
        name: "report_safety_carryover",
        corrupt: async m => {
          await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
            values ('ntwrk', 'ntwrk:nyc', ${`rep-${m.memberId}`}, ${m.personId}::uuid)`;
        },
      },
      {
        name: "age_check_carryover",
        corrupt: async m => {
          await sql`insert into platform.age_check_carryovers (person_id, app_id)
            values (${m.personId}::uuid, 'ntwrk')`;
        },
      },
      {
        name: "matching_ages_signup_eligibility_minor",
        corrupt: async m => {
          await sql`insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
            values (${m.personId}::uuid, 16, ${new Date(clock.now() + 30 * 86_400_000)})`;
        },
      },
      {
        name: "verify_age_fail_facet",
        corrupt: async m => {
          await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
            values ('ntwrk', ${`${m.memberId}:age-fail`}, ${m.memberId}, 'fact', 'Age verification failed', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'stripe_identity', 1, 'confirmed', ${new Date(clock.now())})`;
        },
      },
      {
        name: "age_conflict",
        corrupt: async m => {
          await sql`update platform.people
            set birth_lower = 20050101, birth_upper = 20000101, birth_youngest = 20000101
            where id = ${m.personId}::uuid`;
        },
      },
    ];

    for (const sc of scenarios) {
      const inviter = await joinAdult(s, "ntwrk", "Ari");
      const { token, tokenHash, link } = await issueStoredInvite(s, "ntwrk", inviter.memberId, clock.now());
      const targetPhone = nextPhone();

      // Baseline: clean adult inviter passes referral lookup
      const cleanRef = await (s as any).referralFor("ntwrk", token, clock.now(), targetPhone);
      expect(cleanRef, `${sc.name}: clean baseline should resolve referral`).toBeDefined();

      // Apply DB-level safety/age blocker
      await sc.corrupt(inviter);

      // 1) referralFor must refuse redemption
      const blockedRef = await (s as any).referralFor("ntwrk", token, clock.now(), targetPhone);
      expect(blockedRef, `${sc.name}: referralFor must block held/ineligible inviter`).toBeUndefined();

      // 2) SEND INVITE live turn must NOT stage an expected-invitation challenge
      const stageRes = await sendTurn(s, clock, {
        from: inviter.e164,
        messageId: `inv-stage-${sc.name}`,
        text: `SEND INVITE ${link} TO ${targetPhone}`,
        to: null,
        channel: "blooio",
        transport: "imessage",
        receivedAt: clock.now(),
        app: "ntwrk",
      });
      const stageBody = await stageRes.json();
      expect(
        JSON.stringify(stageBody.replies ?? []),
        `${sc.name}: SEND INVITE must not issue a confirmation code`,
      ).not.toContain("CONFIRM EXPECTED INVITE");

      // Confirm no expected_member_invitations row was staged for this invite
      const stagedRows = await rt.scoped(tx =>
        tx`select 1 from platform.expected_member_invitations where token_hash = ${tokenHash}`,
      );
      expect(stagedRows, `${sc.name}: no expected invitation row should be staged`).toHaveLength(0);
    }
  }, 60_000);

  test("eligibleExpectedInviteRecipient blocks suppressed prospects, age conflicts, and below-minJoinAge targets", async () => {
    const { s, clock } = await bootService({ ntwrkMinJoinAge: 18 });
    const rt = s.runtimeFor("ntwrk")!;
    const suppressedPhone = nextPhone();
    const conflictPhone = nextPhone();
    const teenPhone = nextPhone();
    const cleanPhone = nextPhone();

    const suppressedHash = s.accounts.phoneHash(suppressedPhone);
    await sql`insert into platform.external_prospect_suppressions (city, dedupe_hash, phone_hash, reason, permanent, created_at)
      values ('nyc', ${createHash("sha256").update(suppressedPhone).digest("hex")}, ${suppressedHash}, 'stopped', true, ${new Date(clock.now())})`;

    const conflictHash = s.accounts.phoneHash(conflictPhone);
    await sql`insert into platform.age_floor (phone_hash, lowest_age, at, birth_lower, birth_upper, birth_youngest)
      values (${conflictHash}, 25, ${new Date(clock.now())}, 20050101, 20000101, 20000101)`;

    const teenHash = s.accounts.phoneHash(teenPhone);
    await sql`insert into platform.age_floor (phone_hash, lowest_age, at)
      values (${teenHash}, 15, ${new Date(clock.now())})`;

    const results = await rt.scoped(async tx => ({
      suppressed: await (s as any).eligibleExpectedInviteRecipient(tx, "ntwrk", suppressedPhone),
      conflict: await (s as any).eligibleExpectedInviteRecipient(tx, "ntwrk", conflictPhone),
      teen: await (s as any).eligibleExpectedInviteRecipient(tx, "ntwrk", teenPhone),
      clean: await (s as any).eligibleExpectedInviteRecipient(tx, "ntwrk", cleanPhone),
    }));

    expect(results.clean).toBe(true);
    expect(results.suppressed).toBe(false);
    expect(results.conflict).toBe(false);
    expect(results.teen).toBe(false);
  }, 60_000);

  test("invitationRecipientMayRedeem blocks global safety hold, quarantine, minor signal, and carryovers for existing persons", async () => {
    const { s, clock } = await bootService();
    const rt = s.runtimeFor("ntwrk")!;

    const checks: {
      name: string;
      corrupt: (personId: string) => Promise<void>;
    }[] = [
      {
        name: "global_staff_safety_hold",
        corrupt: async personId => {
          await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
            values (${personId}::uuid, null, gen_random_uuid(), ${new Date(clock.now())})`;
        },
      },
      {
        name: "safety_quarantine",
        corrupt: async personId => {
          await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, origin_ref, active, created_at)
            values (${personId}, 'quarantined', 'ntwrk', ${`q-rec-${personId}`}, true, ${clock.now()})`;
        },
      },
      {
        name: "minor_signal_open",
        corrupt: async personId => {
          await sql`insert into platform.person_minor_signals (person_id, at)
            values (${personId}::uuid, ${new Date(clock.now())})`;
        },
      },
      {
        name: "report_safety_carryover",
        corrupt: async personId => {
          await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
            values ('ntwrk', 'ntwrk:nyc', ${`rep-rec-${personId}`}, ${personId}::uuid)`;
        },
      },
      {
        name: "age_check_carryover",
        corrupt: async personId => {
          await sql`insert into platform.age_check_carryovers (person_id, app_id)
            values (${personId}::uuid, 'ntwrk')`;
        },
      },
    ];

    for (const sc of checks) {
      const candidate = await joinAdult(s, "friendship", "Maya");
      expect(
        await rt.scoped(tx => (s as any).invitationRecipientMayRedeem(tx, "ntwrk", candidate.e164)),
        `${sc.name}: clean baseline should redeem`,
      ).toBe(true);

      await sc.corrupt(candidate.personId);

      expect(
        await rt.scoped(tx => (s as any).invitationRecipientMayRedeem(tx, "ntwrk", candidate.e164)),
        `${sc.name}: blocked person must not redeem invitation`,
      ).toBe(false);
    }
  }, 60_000);
});
