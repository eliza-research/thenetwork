import { createCipheriv, createSecretKey, hkdfSync, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { staffUser } from "../../../apps/observatory/src/staff.ts";
import type { StaffUser } from "../../../apps/observatory/src/types.ts";
import { memberInviteDraftMs } from "../../core/src/generated/memberInvitation.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS, type AppId, type AppInfo } from "../../platform/src/apps.ts";
import { newMemberInvitation, storeMemberInvitation } from "../../platform/src/invite-links.ts";
import { keyedHash } from "../../platform/src/phone.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  EXPECTED_INVITATION_PREFIX, ExpectedMemberInvitations, expectedInvitationRecipientHash, type ExpectedInvitationDelivery,
} from "../service/expected-invitation-store.ts";
import { auditSeedInvitationBatch, seedInvitationBatch } from "../service/seed-invitation-route.ts";
import { memberInvitationLink } from "../src/invitation.ts";

const secret = "integration-fixture-expected-seed-hardening";
const start = Date.UTC(2026, 10, 16, 16);
const owner = (app: AppId) => `${app}_hardening_inviter`;
const phoneA = "+12125550121";
const phoneB = "+12125550122";
const phoneC = "+12125550123";
const phoneD = "+12125550124";
const phoneE = "+12125550125";
const validBatchUuid = "2e43de36-74a3-4e40-96f4-a482a53dc1a8";
const validSeedBatchId = `sib_${"a".repeat(64)}`;

describe.skipIf(!pgAvailable)("expected invitation store and seed invitation route hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  let now = start;
  const store = new ExpectedMemberInvitations(secret, () => now);
  const authorize = async () => true;

  function scoped<T>(app: AppId, work: (tx: SQL) => Promise<T>): Promise<T> {
    return sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', ${app}, true)`;
      return work(tx);
    });
  }

  function inviteText(link: string): string {
    return `Ari invited you to The Network. ${link}\nReply STOP to opt out.`;
  }

  async function enqueue(tx: SQL, invite: ExpectedInvitationDelivery): Promise<string> {
    const text = inviteText(invite.link);
    const at = new Date(now);
    await tx`insert into platform.outbound (id,app_id,line,to_address,kind,body,fingerprint,time_zone,status,next_attempt_at,created_at,updated_at)
      values (${invite.id},${invite.app},'test-line',${invite.to},'transactional',${text},${invite.tokenHash},'America/New_York','pending',${at},${at},${at})`;
    return text;
  }

  async function issueAndStage(app: AppId, to: string, targetStore: ExpectedMemberInvitations = store) {
    const { token, tokenHash } = newMemberInvitation(secret, app);
    const link = memberInvitationLink(APPS[app], token);
    const key = { app, inviterMemberId: owner(app), tokenHash, link, to };
    const staged = await scoped(app, async tx => {
      await storeMemberInvitation(tx, app, key, "friend", now);
      return targetStore.stage(tx, key);
    });
    if (!staged) throw new Error("Expected staged challenge");
    return { ...key, ...staged };
  }

  beforeAll(async () => {
    url = await migratedDb("expected_seed_hardening");
    sql = new SQL(url);
    await sql`insert into network.members (app_id,id,name,home_city)
      values ('ntwrk',${owner("ntwrk")},'Ari','nyc'),('friends',${owner("friends")},'Ari','nyc')`;
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("expectedInvitationRecipientHash and ExpectedMemberInvitations reject weak or control-character secrets, non-canonical phones, and prototype-key or mismatched appInfo", async () => {
    for (const badSecret of ["", "short-secret-15", ` ${secret}`, `${secret} `, `${secret}\u0000`, `${secret}\n`, 123 as unknown as string]) {
      expect(() => expectedInvitationRecipientHash(badSecret, phoneA)).toThrow(TypeError);
      expect(() => new ExpectedMemberInvitations(badSecret, () => start)).toThrow(TypeError);
    }
    for (const badPhone of ["", "212-555-0121", "+1 212 555 0121", "not-a-phone", `${phoneA}\u0000`, null as unknown as string]) {
      expect(() => expectedInvitationRecipientHash(secret, badPhone)).toThrow(TypeError);
    }
    expect(expectedInvitationRecipientHash(secret, phoneA)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => new ExpectedMemberInvitations(secret, "bad" as unknown as () => number)).toThrow(TypeError);
    expect(() => new ExpectedMemberInvitations(secret, () => start, "bad" as unknown as (app: AppId) => Pick<AppInfo, "id" | "domain">)).toThrow(TypeError);

    const { token, tokenHash } = newMemberInvitation(secret, "ntwrk");
    const link = memberInvitationLink(APPS.ntwrk, token);
    const protoApp = "toString" as unknown as AppId;
    await scoped("ntwrk", async tx => {
      expect(await store.stage(tx, { app: protoApp, inviterMemberId: owner("ntwrk"), tokenHash, to: phoneA, link })).toBeUndefined();
      expect(await store.challengeCanReplay(tx, {
        app: protoApp, inviterMemberId: owner("ntwrk"), to: phoneA, link, code: `mit_${"a".repeat(32)}`, transportAvailable: true,
      })).toBe(false);
      expect(await store.confirm(tx, {
        app: protoApp, inviterMemberId: owner("ntwrk"), code: `mit_${"a".repeat(32)}`, transportAvailable: true,
      }, authorize, enqueue)).toBeUndefined();
      expect(await store.currentDelivery(tx, {
        app: protoApp, id: `${EXPECTED_INVITATION_PREFIX}${"a".repeat(64)}`, to: phoneA, body: "hello",
      })).toBeUndefined();
      expect(await store.markDeliveryAttempt(tx, {
        app: protoApp, id: `${EXPECTED_INVITATION_PREFIX}${"a".repeat(64)}`, to: phoneA, body: "hello",
      })).toBe(false);
      expect(await store.verifyRecipient(tx, { app: protoApp, tokenHash, to: phoneA })).toBe(false);
      await expect(store.purgeExpired(tx, protoApp)).resolves.toBeUndefined();
    });

    const mismatchedAppStore = new ExpectedMemberInvitations(secret, () => now, () => APPS.slop);
    const throwingAppStore = new ExpectedMemberInvitations(secret, () => now, () => {
      throw new Error("appInfo boom");
    });
    await scoped("ntwrk", async tx => {
      await storeMemberInvitation(tx, "ntwrk", { tokenHash, inviterMemberId: owner("ntwrk") }, "friend", now);
      expect(await mismatchedAppStore.stage(tx, { app: "ntwrk", inviterMemberId: owner("ntwrk"), tokenHash, to: phoneA, link })).toBeUndefined();
      expect(await throwingAppStore.stage(tx, { app: "ntwrk", inviterMemberId: owner("ntwrk"), tokenHash, to: phoneA, link })).toBeUndefined();
    });
  });

  test("ExpectedMemberInvitations snapshots inputs once across async SQL boundaries and rejects revoked proxies and coerced challenge values", async () => {
    now = start;
    const { proxy: revoked, revoke } = Proxy.revocable({
      app: "ntwrk" as AppId,
      inviterMemberId: owner("ntwrk"),
      tokenHash: "a".repeat(64),
      to: phoneA,
      link: "https://ntwrk.party/SKILL.md#invite=" + "a".repeat(43),
      code: `mit_${"a".repeat(32)}`,
      transportAvailable: true,
      id: `${EXPECTED_INVITATION_PREFIX}${"a".repeat(64)}`,
      body: "hello",
    }, {});
    revoke();

    await scoped("ntwrk", async tx => {
      expect(await store.stage(tx, revoked)).toBeUndefined();
      expect(await store.challengeCanReplay(tx, revoked)).toBe(false);
      expect(await store.confirm(tx, revoked, authorize, enqueue)).toBeUndefined();
      expect(await store.currentDelivery(tx, revoked)).toBeUndefined();
      expect(await store.markDeliveryAttempt(tx, revoked)).toBe(false);
      expect(await store.verifyRecipient(tx, revoked)).toBe(false);
    });

    const { token, tokenHash } = newMemberInvitation(secret, "ntwrk");
    const link = memberInvitationLink(APPS.ntwrk, token);
    let inviterReads = 0;
    const singleReadStageInput = {
      app: "ntwrk" as const,
      get inviterMemberId() {
        inviterReads += 1;
        return inviterReads === 1 ? owner("ntwrk") : "tampered_inviter";
      },
      tokenHash,
      to: phoneA,
      link,
    };
    const staged = await scoped("ntwrk", async tx => {
      await storeMemberInvitation(tx, "ntwrk", { tokenHash, inviterMemberId: owner("ntwrk") }, "friend", now);
      return store.stage(tx, singleReadStageInput);
    });
    expect(inviterReads).toBe(1);
    expect(staged).toBeDefined();
    if (!staged) throw new Error("Expected stage to succeed with single-read inviterMemberId");

    const coercedCode = { toString: () => staged.code } as unknown as string;
    await scoped("ntwrk", async tx => {
      expect(await store.challengeCanReplay(tx, {
        app: "ntwrk", inviterMemberId: owner("ntwrk"), to: phoneA, link, code: coercedCode, transportAvailable: true,
      })).toBe(false);
      expect(await store.challengeCanReplay(tx, {
        app: "ntwrk", inviterMemberId: owner("ntwrk"), to: phoneA, link, code: staged.code, transportAvailable: "true" as unknown as boolean,
      })).toBe(false);
      expect(await store.confirm(tx, {
        app: "ntwrk", inviterMemberId: owner("ntwrk"), code: coercedCode, transportAvailable: true,
      }, authorize, enqueue)).toBeUndefined();
    });

    await expect(scoped("ntwrk", tx => store.confirm(tx, {
      app: "ntwrk", inviterMemberId: owner("ntwrk"), code: staged.code, transportAvailable: true,
    }, authorize, async () => "   "))).rejects.toThrow("Expected invitation queue write did not match");

    let seenByEnqueue: ExpectedInvitationDelivery | undefined;
    const outcome = await scoped("ntwrk", tx => store.confirm(tx, {
      app: "ntwrk", inviterMemberId: owner("ntwrk"), code: staged.code, transportAvailable: true,
    }, async (_inner, context) => {
      context.to = phoneB;
      context.id = `${EXPECTED_INVITATION_PREFIX}${"0".repeat(64)}`;
      return true;
    }, async (inner, context) => {
      seenByEnqueue = { ...context };
      return enqueue(inner, context);
    }));
    expect(outcome).toBe("queued");
    expect(seenByEnqueue?.to).toBe(phoneA);

    const [outbound] = await sql<{ id: string }[]>`select id from platform.outbound where app_id='ntwrk' and to_address=${phoneA}`;
    if (!outbound) throw new Error("Expected queued outbound row");

    let toReads = 0;
    const singleReadDelivery = {
      app: "ntwrk" as const,
      id: outbound.id,
      get to() {
        toReads += 1;
        return toReads === 1 ? phoneA : phoneB;
      },
      body: inviteText(link),
    };
    await scoped("ntwrk", async tx => {
      await tx`update platform.outbound set status='sending' where id=${outbound.id}`;
      expect(await store.markDeliveryAttempt(tx, singleReadDelivery)).toBe(true);
    });
    expect(toReads).toBe(1);
    expect(await scoped("ntwrk", tx => store.decline(tx, phoneA))).toBe(true);
  });

  test("ExpectedMemberInvitations rejects non-digest tokenHash without poisoning SQL transactions and requires exact plain recipient objects", async () => {
    now = start;
    const { token } = newMemberInvitation(secret, "ntwrk");
    const link = memberInvitationLink(APPS.ntwrk, token);

    await scoped("ntwrk", async tx => {
      for (const badHash of ["", "not-a-digest", "A".repeat(64), `${"a".repeat(63)}\u0000`]) {
        expect(await store.stage(tx, { app: "ntwrk", inviterMemberId: owner("ntwrk"), tokenHash: badHash, to: phoneB, link })).toBeUndefined();
        expect(await store.verifyRecipient(tx, { app: "ntwrk", tokenHash: badHash, to: phoneB })).toBe(false);
      }
      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });

    const inheritedRecipient = Object.create({ to: phoneB, link }) as { to: string; link: string };
    const { token: validToken, tokenHash: validHash } = newMemberInvitation(secret, "ntwrk");
    const validLink = memberInvitationLink(APPS.ntwrk, validToken);
    Object.setPrototypeOf(inheritedRecipient, { to: phoneB, link: validLink });
    await scoped("ntwrk", async tx => {
      await storeMemberInvitation(tx, "ntwrk", { tokenHash: validHash, inviterMemberId: owner("ntwrk") }, "friend", now);
      expect(await store.stage(tx, Object.assign(Object.create({ to: phoneB, link: validLink }), {
        app: "ntwrk" as const, inviterMemberId: owner("ntwrk"), tokenHash: validHash,
      }))).toBeUndefined();
    });

    const staged = await issueAndStage("ntwrk", phoneB);
    const challengeDigest = keyedHash(secret, JSON.stringify(["expected_invitation_challenge", staged.app, staged.inviterMemberId, staged.code]));
    const aad = Buffer.from(JSON.stringify(["expected-invitation-v1", staged.app, staged.tokenHash, staged.inviterMemberId, challengeDigest, staged.expiresAt]));
    const key = createSecretKey(Buffer.from(hkdfSync("sha256", secret, "thenetwork", "expected-invitation-v1", 32)));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const extraPayload = Buffer.from(JSON.stringify({ to: staged.to, link: staged.link, extra: "unexpected" }));
    const ciphertext = Buffer.concat([cipher.update(extraPayload), cipher.final()]);
    const authTag = cipher.getAuthTag();

    await scoped("ntwrk", async tx => {
      await tx`update platform.expected_member_invitations set nonce=${nonce},ciphertext=${ciphertext},auth_tag=${authTag}
        where app_id=${staged.app} and token_hash=${staged.tokenHash}`;
      expect(await store.challengeCanReplay(tx, { ...staged, transportAvailable: true })).toBe(false);
      expect(await store.confirm(tx, { ...staged, transportAvailable: true }, authorize, enqueue)).toBeUndefined();
    });
  });

  test("ExpectedMemberInvitations enforces safe-integer epoch bounds, confirm clock monotonicity, and check-constraint skew safety", async () => {
    now = start + 10_000;
    const pending = await issueAndStage("ntwrk", phoneC);

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, -1, start + 0.5, 8_640_000_000_000_001]) {
      now = badNow;
      await scoped("ntwrk", async tx => {
        expect(await store.stage(tx, pending)).toBeUndefined();
        expect(await store.challengeCanReplay(tx, { ...pending, transportAvailable: true })).toBe(false);
        expect(await store.confirm(tx, { ...pending, transportAvailable: true }, authorize, enqueue)).toBeUndefined();
        expect(await store.currentDelivery(tx, {
          app: "ntwrk", id: `${EXPECTED_INVITATION_PREFIX}${"a".repeat(64)}`, to: phoneC, body: inviteText(pending.link),
        })).toBeUndefined();
        expect(await store.markDeliveryAttempt(tx, {
          app: "ntwrk", id: `${EXPECTED_INVITATION_PREFIX}${"a".repeat(64)}`, to: phoneC, body: inviteText(pending.link),
        })).toBe(false);
        expect(await store.verifyRecipient(tx, pending)).toBe(false);
        expect(await store.decline(tx, phoneC)).toBe(false);
        await expect(store.purgeExpired(tx, "ntwrk")).resolves.toBeUndefined();
      });
    }

    now = start + 20_000;
    const nonMonotonic = await scoped("ntwrk", tx => store.confirm(tx, { ...pending, transportAvailable: true }, async () => {
      now = start + 15_000;
      return true;
    }, enqueue));
    expect(nonMonotonic).toBeUndefined();
    expect(await sql`select recipient_hash from platform.expected_invitation_contacts where recipient_hash=${expectedInvitationRecipientHash(secret, phoneC)}`)
      .toHaveLength(0);

    now = start + 25_000;
    expect(await scoped("ntwrk", tx => store.confirm(tx, { ...pending, transportAvailable: true }, authorize, enqueue))).toBe("queued");
    const [outbound] = await sql<{ id: string }[]>`select id from platform.outbound where app_id='ntwrk' and to_address=${phoneC}`;
    if (!outbound) throw new Error("Expected outbound row after monotonic confirm");
    const deliveryKey = { app: "ntwrk" as const, id: outbound.id, to: phoneC, body: inviteText(pending.link) };

    now = start + 20_000;
    await scoped("ntwrk", async tx => {
      await tx`update platform.outbound set status='sending' where id=${outbound.id}`;
      expect(await store.markDeliveryAttempt(tx, deliveryKey)).toBe(false);
      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });

    now = start + 30_000;
    await scoped("ntwrk", async tx => {
      expect(await store.markDeliveryAttempt(tx, deliveryKey)).toBe(true);
    });

    now = start + 29_500;
    await scoped("ntwrk", async tx => {
      expect(await store.decline(tx, phoneC)).toBe(true);
      expect(await store.verifyRecipient(tx, pending)).toBe(false);
    });
    const [contact] = await sql<{ attempted_at: Date; declined_at: Date }[]>`select attempted_at,declined_at
      from platform.expected_invitation_contacts where recipient_hash=${expectedInvitationRecipientHash(secret, phoneC)}`;
    expect(contact?.declined_at.getTime()).toBe(start + 30_000);
    expect(contact?.attempted_at.getTime()).toBe(start + 30_000);

    now = start + memberInviteDraftMs + 50_000;
    const stale = await issueAndStage("friends", phoneD);
    now += memberInviteDraftMs;
    await scoped("friends", tx => store.purgeExpired(tx, "friends"));
    expect(await scoped("friends", tx => tx`select 1 from platform.expected_member_invitations where token_hash=${stale.tokenHash}`)).toHaveLength(0);
  });

  test("seedInvitationBatch snapshots plain objects and dense arrays once, handles revoked proxies, and rejects C0/DEL control characters and lone surrogates", () => {
    const { proxy: revokedInput, revoke: revokeInput } = Proxy.revocable({ batchId: validBatchUuid, invitations: [] }, {});
    revokeInput();
    expect(seedInvitationBatch(revokedInput)).toBeUndefined();

    const { proxy: revokedArray, revoke: revokeArray } = Proxy.revocable([{ phone: phoneD, city: "nyc", vouch: "Trusted cohort lead" }], {});
    revokeArray();
    expect(seedInvitationBatch({ batchId: validBatchUuid, invitations: revokedArray })).toBeUndefined();

    const { proxy: revokedEntry, revoke: revokeEntry } = Proxy.revocable({ phone: phoneD, city: "nyc", vouch: "Trusted cohort lead" }, {});
    revokeEntry();
    expect(seedInvitationBatch({ batchId: validBatchUuid, invitations: [revokedEntry] })).toBeUndefined();

    const withProto = Object.assign(Object.create({ inherited: true }), {
      batchId: validBatchUuid,
      invitations: [{ phone: phoneD, city: "nyc", vouch: "Trusted cohort lead" }],
    });
    expect(seedInvitationBatch(withProto)).toBeUndefined();

    const withSymbol = {
      batchId: validBatchUuid,
      invitations: [{ phone: phoneD, city: "nyc", vouch: "Trusted cohort lead" }],
      [Symbol("extra")]: true,
    };
    expect(seedInvitationBatch(withSymbol)).toBeUndefined();

    const sparse: unknown[] = [];
    sparse.length = 1;
    expect(seedInvitationBatch({ batchId: validBatchUuid, invitations: sparse })).toBeUndefined();

    let getterReads = 0;
    const getterBatch = {
      get batchId() {
        getterReads += 1;
        return getterReads <= 2 ? validBatchUuid : "evil-batch-id";
      },
      invitations: [{ phone: phoneD, city: "nyc", vouch: "Trusted cohort lead" }],
    };
    expect(seedInvitationBatch(getterBatch)).toBeUndefined();

    for (const badVouch of ["\u0000bad", "bad\u0007bell", "bad\u001b[31mansi", "bad\u007fdel", "line1\nline2", "surrogate \ud800"]) {
      expect(seedInvitationBatch({
        batchId: validBatchUuid,
        invitations: [{ phone: phoneD, city: "nyc", vouch: badVouch }],
      })).toBeUndefined();
    }

    const parsed = seedInvitationBatch({
      batchId: validBatchUuid,
      invitations: [
        { phone: "(212) 555-0124", city: "nyc", vouch: "  Met Maya at SF founder dinner — é  " },
        { phone: phoneE, city: "sf", vouch: "Known three years through robotics lab." },
      ],
    });
    expect(parsed).toEqual({
      requestId: validBatchUuid,
      entries: [
        { e164: phoneD, homeCity: "nyc", vouchNote: "Met Maya at SF founder dinner — é" },
        { e164: phoneE, homeCity: "sf", vouchNote: "Known three years through robotics lab." },
      ],
    });
  });

  test("auditSeedInvitationBatch snapshots StaffUser once and rejects blank or control-character actors, non-admin roles, malformed batch IDs, invalid counts, and out-of-range timestamps", async () => {
    const validAdmin = staffUser("admin@ntwrk.party", [{ role: "admin", app: "ntwrk" }], "sso");
    const reviewerOnly = staffUser("rev@ntwrk.party", [{ role: "reviewer", app: "ntwrk" }], "sso");
    const wrongAppAdmin = staffUser("admin@slop.date", [{ role: "admin", app: "slop" }], "sso");
    const blankAdmin = staffUser("   ", [{ role: "admin", app: "ntwrk" }], "sso");
    const controlAdmin = staffUser("admin\u0000@ntwrk.party", [{ role: "admin", app: "ntwrk" }], "sso");
    const { proxy: revokedUser, revoke } = Proxy.revocable(validAdmin, {});
    revoke();

    await scoped("ntwrk", async tx => {
      await expect(auditSeedInvitationBatch(tx, "ntwrk", blankAdmin, validSeedBatchId, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", controlAdmin, validSeedBatchId, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", revokedUser, validSeedBatchId, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", reviewerOnly, validSeedBatchId, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", wrongAppAdmin, validSeedBatchId, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "invalid" as unknown as AppId, validAdmin, validSeedBatchId, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validBatchUuid, 2, start)).rejects.toThrow(TypeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 0, start)).rejects.toThrow(RangeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 101, start)).rejects.toThrow(RangeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 1.5, start)).rejects.toThrow(RangeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 2, Number.NaN)).rejects.toThrow(RangeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 2, -1)).rejects.toThrow(RangeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 2, start + 0.5)).rejects.toThrow(RangeError);
      await expect(auditSeedInvitationBatch(tx, "ntwrk", validAdmin, validSeedBatchId, 2, 8_640_000_000_000_001)).rejects.toThrow(RangeError);
    });

    expect(await sql`select id from network.staff_audit where action='issue_seed_invitation_batch'`).toHaveLength(0);

    let idReads = 0;
    let grantsReads = 0;
    const singleReadAdmin = {
      get id() {
        idReads += 1;
        if (idReads > 1) throw new Error("StaffUser.id read more than once");
        return "founder@ntwrk.party";
      },
      roles: ["admin" as const],
      get grants() {
        grantsReads += 1;
        if (grantsReads > 1) throw new Error("StaffUser.grants read more than once");
        return [{ role: "admin" as const, app: "ntwrk" }];
      },
      via: "sso" as const,
    } satisfies StaffUser;

    await scoped("ntwrk", tx => auditSeedInvitationBatch(tx, "ntwrk", singleReadAdmin, validSeedBatchId, 3, start));
    expect(idReads).toBe(1);
    expect(grantsReads).toBe(1);

    const rows = await sql<{ actor: string; roles: string[]; target_id: string; detail: { count: number }; app_id: string }[]>`
      select actor,roles,target_id,detail,app_id from network.staff_audit where action='issue_seed_invitation_batch'`;
    expect([...rows]).toEqual([{
      actor: "founder@ntwrk.party",
      roles: ["admin"],
      target_id: validSeedBatchId,
      detail: { count: 3 },
      app_id: "ntwrk",
    }]);
  });
});
