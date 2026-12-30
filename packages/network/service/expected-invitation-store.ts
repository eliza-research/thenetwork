import { publicAppId } from "../../core/src/types.ts";
import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, randomBytes } from "node:crypto";
import {
  expectedInviteChallengeCanReplay, expectedInviteChallengeLive, expectedInviteLive, expectedInviteMayAccept, expectedInviteMayDecline,
  expectedInviteMayDispatch, expectedInviteMayStage,
} from "@thenetwork/core/rules/expectedMemberInvitation";
import { memberInviteDraftMs, memberInviteWindowMs } from "@thenetwork/core/rules/memberInvitation";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { APPS, isAppId, type AppInfo } from "@thenetwork/platform/apps";
import { memberInvitationHash } from "@thenetwork/platform/invite-links";
import { keyedHash, normalizePhone } from "@thenetwork/platform/phone";
import { isMemberInvitationLink } from "../src/invitation.ts";

type AppId = AppInfo["id"];
type InviteOwner = { app: AppId; inviterMemberId: string };
type InviteKey = { app: AppId; tokenHash: string };
type DeliveryKey = { app: AppId; id: string; to: string; body: string };
type PrivateRecipient = { to: string; link: string };
type StagedRecipient = { nonce: Buffer; ciphertext: Buffer; auth_tag: Buffer };

export interface ExpectedInvitationDelivery extends InviteOwner, InviteKey, PrivateRecipient {
  id: string;
  expiresAt: number;
}

export type ExpectedInvitationBinding = InviteOwner & InviteKey & { expiresAt: number };

type InviteRow = { inviter_member_id: string; expires_at: Date; expected_recipient_hash: string | null };
type PendingRow = { staged_at: Date; expires_at: Date; queued_at: Date | null } & (StagedRecipient | { nonce: null; ciphertext: null; auth_tag: null });
type QueuedRow = { queued_at: Date; attempted_at: Date | null; body_hash: string };
type OutboundRow = { status: string; note: string | null };

const ALGORITHM = "aes-256-gcm";
const TAG_BYTES = 16;
const MAX_CIPHERTEXT_BYTES = 240;
const MIN_SECRET_CHARS = 16;
const MAX_SECRET_CHARS = 4096;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const CHALLENGE = /^mit_[a-p]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
export const EXPECTED_INVITATION_PREFIX = "expected-invite:";

const validSecret = (value: unknown): value is string =>
  typeof value === "string" && value.length >= MIN_SECRET_CHARS && value.length <= MAX_SECRET_CHARS
  && value === value.trim() && !CONTROL_CHAR.test(value);

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && MEMBER_ID.test(value);

const validCanonicalPhone = (value: unknown): value is string =>
  typeof value === "string" && normalizePhone(value) === value;

const validDigest = (value: unknown): value is string =>
  typeof value === "string" && DIGEST.test(value);

const validChallenge = (value: unknown): value is string =>
  typeof value === "string" && CHALLENGE.test(value);

const validQueueBody = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && !value.includes("\u0000");

function readOwnFields(input: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (!Object.hasOwn(input, key)) return;
      out[key] = (input as Record<string, unknown>)[key];
    }
    return out;
  } catch {
    return;
  }
}

function readExactPlainDataObject(input: unknown, expectedKeys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return;
    const ownKeys = Reflect.ownKeys(input);
    if (ownKeys.length !== expectedKeys.length) return;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of ownKeys) {
      if (typeof key === "symbol" || key === "__proto__" || !expectedKeys.includes(key)) return;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return;
  }
}

export function expectedInvitationRecipientHash(secret: string, e164: string): string {
  if (!validSecret(secret) || !validCanonicalPhone(e164)) {
    throw new TypeError("Invalid expected invitation recipient hash input");
  }
  return keyedHash(secret, `expected_invitation_recipient:${e164}`);
}

function newChallenge(): string {
  return `mit_${randomBytes(16).toString("hex").replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)))}`;
}

/** Call with the transaction that owns the signed reply, carrier claim, or membership write. */
export class ExpectedMemberInvitations {
  private readonly encryptionKey;

  constructor(
    private readonly secret: string,
    private readonly now: () => number,
    private readonly appInfo: (app: AppId) => Pick<AppInfo, "id" | "domain"> = app => APPS[app],
  ) {
    if (!validSecret(secret) || typeof now !== "function" || typeof appInfo !== "function") {
      throw new TypeError("Invalid ExpectedMemberInvitations configuration");
    }
    const material = Buffer.from(hkdfSync("sha256", secret, "thenetwork", "expected-invitation-v1", 32));
    try {
      this.encryptionKey = createSecretKey(material);
    } finally {
      material.fill(0);
    }
  }

  private readNow(): number | undefined {
    try {
      const value = this.now();
      return validEpochMs(value) ? value : undefined;
    } catch {
      return;
    }
  }

  private resolveAppInfo(app: unknown): { id: AppId; domain: string } | undefined {
    if (!isAppId(app)) return;
    try {
      const info = this.appInfo(app);
      if (!info || typeof info !== "object" || Array.isArray(info)) return;
      const id = info.id;
      const domain = info.domain;
      if (id !== app || typeof domain !== "string" || domain.length === 0 || domain.length > 160
        || domain !== domain.trim() || CONTROL_CHAR.test(domain) || /[/?#\s]/u.test(domain)) return;
      return { id, domain };
    } catch {
      return;
    }
  }

  private validateRecipientFields(key: InviteKey, info: { id: AppId; domain: string }, to: unknown, link: unknown): PrivateRecipient | undefined {
    if (!validCanonicalPhone(to) || typeof link !== "string"
      || !isMemberInvitationLink(info, link) || memberInvitationHash(this.secret, key.app, link.slice(-43)) !== key.tokenHash) return;
    return { to, link };
  }

  private parseSealedRecipient(key: InviteKey, info: { id: AppId; domain: string }, value: unknown): PrivateRecipient | undefined {
    const plain = readExactPlainDataObject(value, ["to", "link"]);
    if (!plain) return;
    return this.validateRecipientFields(key, info, plain.to, plain.link);
  }

  private challengeHash(input: InviteOwner, code: string): string {
    return keyedHash(this.secret, JSON.stringify(["expected_invitation_challenge", publicAppId(input.app), input.inviterMemberId, code]));
  }

  private bodyHash(body: string): string {
    return keyedHash(this.secret, `expected_invitation_body:${body}`);
  }

  private lockInvitation(tx: SQL, key: InviteKey, at: Date) {
    return tx<InviteRow[]>`select inviter_member_id,expires_at,expected_recipient_hash from platform.member_invitations
      where app_id=${key.app} and token_hash=${key.tokenHash} and issued_at<=${at} and expires_at>${at} and redeemed_at is null for update`;
  }

  private context(key: InviteKey & InviteOwner, hash: string, expiresAt: number): Buffer {
    return Buffer.from(JSON.stringify(["expected-invitation-v1", publicAppId(key.app), key.tokenHash, key.inviterMemberId, hash, expiresAt]));
  }

  private seal(key: InviteKey & InviteOwner, hash: string, expiresAt: number, recipient: PrivateRecipient): StagedRecipient {
    const nonce = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.encryptionKey, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(this.context(key, hash, expiresAt));
    const clear = Buffer.from(JSON.stringify({ to: recipient.to, link: recipient.link }));
    try {
      return { nonce, ciphertext: Buffer.concat([cipher.update(clear), cipher.final()]), auth_tag: cipher.getAuthTag() };
    } finally {
      clear.fill(0);
    }
  }

  private open(key: InviteKey & InviteOwner, info: { id: AppId; domain: string }, hash: string, row: PendingRow): PrivateRecipient | undefined {
    if (!row.nonce || !row.auth_tag || !row.ciphertext) return;
    if (row.nonce.byteLength !== 12 || row.auth_tag.byteLength !== TAG_BYTES
      || row.ciphertext.byteLength < 1 || row.ciphertext.byteLength > MAX_CIPHERTEXT_BYTES) return;
    const expiresAt = row.expires_at instanceof Date ? row.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(expiresAt)) return;
    try {
      const decipher = createDecipheriv(ALGORITHM, this.encryptionKey, row.nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(this.context(key, hash, expiresAt));
      decipher.setAuthTag(row.auth_tag);
      const clear = decipher.update(row.ciphertext);
      try {
        const tail = decipher.final();
        const combined = tail.byteLength === 0 ? clear : Buffer.concat([clear, tail]);
        try {
          return this.parseSealedRecipient(key, info, JSON.parse(combined.toString("utf8")));
        } finally {
          if (combined !== clear) combined.fill(0);
        }
      } finally {
        clear.fill(0);
      }
    } catch {
      return;
    }
  }

  async stage(tx: SQL, input: InviteKey & InviteOwner & PrivateRecipient): Promise<{ code: string; expiresAt: number } | undefined> {
    const snap = readOwnFields(input, ["app", "inviterMemberId", "tokenHash", "to", "link"]);
    if (!snap) return;
    const info = this.resolveAppInfo(snap.app);
    const inviterMemberId = snap.inviterMemberId;
    const tokenHash = snap.tokenHash;
    if (!info || !validMemberId(inviterMemberId) || !validDigest(tokenHash)) return;
    const key = { app: info.id, inviterMemberId, tokenHash };
    const recipient = this.validateRecipientFields(key, info, snap.to, snap.link);
    if (!recipient) return;
    const now = this.readNow();
    if (now === undefined) return;
    const at = new Date(now);
    const [invite] = await this.lockInvitation(tx, key, at);
    if (!invite || invite.inviter_member_id !== key.inviterMemberId || invite.expected_recipient_hash !== null) return;
    const inviteExpiresAt = invite.expires_at instanceof Date ? invite.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(inviteExpiresAt) || inviteExpiresAt <= now) return;
    const draftCeiling = Math.min(MAX_EPOCH_MS, now + memberInviteDraftMs);
    const expiresAt = Math.min(draftCeiling, inviteExpiresAt);
    if (!validEpochMs(expiresAt) || expiresAt <= now) return;
    const code = newChallenge();
    const hash = this.challengeHash(key, code);
    const { nonce, ciphertext, auth_tag } = this.seal(key, hash, expiresAt, recipient);
    if (ciphertext.byteLength < 1 || ciphertext.byteLength > MAX_CIPHERTEXT_BYTES) return;
    const changed = await tx`insert into platform.expected_member_invitations (app_id,token_hash,challenge_hash,staged_at,expires_at,nonce,ciphertext,auth_tag)
      values (${key.app},${key.tokenHash},${hash},${at},${new Date(expiresAt)},${nonce},${ciphertext},${auth_tag})
      on conflict (app_id,token_hash) do update set challenge_hash=excluded.challenge_hash,staged_at=excluded.staged_at,
        expires_at=excluded.expires_at,nonce=excluded.nonce,ciphertext=excluded.ciphertext,auth_tag=excluded.auth_tag
        where expected_member_invitations.queued_at is null returning token_hash`;
    if (changed.length === 1) return { code, expiresAt };
  }

  async challengeCanReplay(tx: SQL, input: InviteOwner & PrivateRecipient & { code: string; transportAvailable: boolean }): Promise<boolean> {
    const snap = readOwnFields(input, ["app", "inviterMemberId", "to", "link", "code", "transportAvailable"]);
    if (!snap || snap.transportAvailable !== true || !validChallenge(snap.code) || !validMemberId(snap.inviterMemberId)
      || !validCanonicalPhone(snap.to) || typeof snap.link !== "string") return false;
    const info = this.resolveAppInfo(snap.app);
    if (!info || !isMemberInvitationLink(info, snap.link)) return false;
    const tokenHash = memberInvitationHash(this.secret, info.id, snap.link.slice(-43));
    if (!tokenHash || !validDigest(tokenHash)) return false;
    const now = this.readNow();
    if (now === undefined) return false;
    const key = { app: info.id, inviterMemberId: snap.inviterMemberId, tokenHash };
    const hash = this.challengeHash(key, snap.code);
    const at = new Date(now);
    const [pending] = await tx<PendingRow[]>`select pending.staged_at,pending.expires_at,pending.queued_at,
      pending.nonce,pending.ciphertext,pending.auth_tag
      from platform.expected_member_invitations pending join platform.member_invitations invite
        on invite.app_id=pending.app_id and invite.token_hash=pending.token_hash
      where pending.app_id=${key.app} and pending.token_hash=${tokenHash} and pending.challenge_hash=${hash}
        and invite.inviter_member_id=${key.inviterMemberId} and invite.expected_recipient_hash is null and invite.redeemed_at is null
        and invite.issued_at<=${at} and invite.expires_at>${at}`;
    if (!pending) return false;
    const stagedAt = pending.staged_at instanceof Date ? pending.staged_at.getTime() : Number.NaN;
    const expiresAt = pending.expires_at instanceof Date ? pending.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(stagedAt) || !validEpochMs(expiresAt) || now < stagedAt) return false;
    const recipient = this.open(key, info, hash, pending);
    return expectedInviteChallengeCanReplay(true, pending.queued_at === null,
      recipient?.to === snap.to && recipient.link === snap.link, stagedAt, now, expiresAt);
  }

  async confirm(
    tx: SQL, input: InviteOwner & { code: string; transportAvailable: boolean },
    authorize: (tx: SQL, context: ExpectedInvitationDelivery) => Promise<boolean>,
    enqueue: (tx: SQL, context: ExpectedInvitationDelivery) => Promise<string>,
  ): Promise<"queued" | "replayed" | undefined> {
    if (typeof authorize !== "function" || typeof enqueue !== "function") return;
    const snap = readOwnFields(input, ["app", "inviterMemberId", "code", "transportAvailable"]);
    if (!snap || snap.transportAvailable !== true || !validChallenge(snap.code) || !validMemberId(snap.inviterMemberId)) return;
    const info = this.resolveAppInfo(snap.app);
    if (!info) return;
    const startedAt = this.readNow();
    if (startedAt === undefined) return;
    const owner = { app: info.id, inviterMemberId: snap.inviterMemberId };
    const hash = this.challengeHash(owner, snap.code);
    const [found] = await tx<{ token_hash: string }[]>`select token_hash from platform.expected_member_invitations
      where app_id=${owner.app} and challenge_hash=${hash}`;
    if (!found || !validDigest(found.token_hash)) return;
    const key = { ...owner, tokenHash: found.token_hash };
    const [invite] = await this.lockInvitation(tx, key, new Date(startedAt));
    if (!invite || invite.inviter_member_id !== owner.inviterMemberId) return;
    const inviteExpiresAt = invite.expires_at instanceof Date ? invite.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(inviteExpiresAt) || !expectedInviteLive(startedAt, inviteExpiresAt)) return;
    const [pending] = await tx<PendingRow[]>`select staged_at,expires_at,queued_at,nonce,ciphertext,auth_tag
      from platform.expected_member_invitations where app_id=${key.app} and token_hash=${key.tokenHash} and challenge_hash=${hash} for update`;
    if (!pending) return;
    if (pending.queued_at !== null) return "replayed";
    const challengeIssuedAt = pending.staged_at instanceof Date ? pending.staged_at.getTime() : Number.NaN;
    const challengeExpiresAt = pending.expires_at instanceof Date ? pending.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(challengeIssuedAt) || !validEpochMs(challengeExpiresAt) || startedAt < challengeIssuedAt) return;
    if (invite.expected_recipient_hash !== null || !expectedInviteChallengeLive(challengeIssuedAt, startedAt, challengeExpiresAt)) return;
    const recipient = this.open(key, info, hash, pending);
    if (!recipient) return;
    const delivery: ExpectedInvitationDelivery = {
      app: key.app, inviterMemberId: key.inviterMemberId, tokenHash: key.tokenHash, ...recipient,
      id: `${EXPECTED_INVITATION_PREFIX}${hash}`, expiresAt: inviteExpiresAt,
    };
    // The authority callback rechecks the distinct recipient, current issuer and ordinary app restrictions.
    if (!await authorize(tx, { ...delivery })) return;
    const now = this.readNow();
    if (now === undefined || now < startedAt || now < challengeIssuedAt) return;
    const challengeCurrent = expectedInviteChallengeLive(challengeIssuedAt, now, challengeExpiresAt);
    if (!challengeCurrent || !expectedInviteLive(now, delivery.expiresAt)) return;
    const at = new Date(now);
    const recipientHash = expectedInvitationRecipientHash(this.secret, recipient.to);
    const windowStart = new Date(now - memberInviteWindowMs);
    const reserved = await tx`insert into platform.expected_invitation_contacts (recipient_hash,reserved_at)
      values (${recipientHash},${at}) on conflict (recipient_hash) do update set reserved_at=excluded.reserved_at
      where expected_invitation_contacts.declined_at is null and expected_invitation_contacts.reserved_at<=${windowStart}
        and (expected_invitation_contacts.attempted_at is null or expected_invitation_contacts.attempted_at<=${windowStart})
      returning recipient_hash`;
    if (!expectedInviteMayStage({
      direct: true, confirmedExpected: true, exactTarget: true, distinctRecipient: true, issuerCurrent: true,
      reviewClear: true, recipientAllowed: true, firstContact: reserved.length === 1,
      transportAvailable: true, challengeCurrent, now, expiresAt: delivery.expiresAt,
    })) return;
    const body = await enqueue(tx, { ...delivery });
    if (!validQueueBody(body)) throw new Error("Expected invitation queue write did not match");
    const [queued] = await tx`select id from platform.outbound where app_id=${key.app} and id=${delivery.id}
      and to_address=${recipient.to} and body=${body} and kind='transactional' and member_id is null and status='pending'`;
    if (!queued) throw new Error("Expected invitation queue write did not match");
    await tx`update platform.member_invitations set expected_recipient_hash=${recipientHash}
      where app_id=${key.app} and token_hash=${key.tokenHash}`;
    await tx`update platform.expected_member_invitations set queued_at=${at},body_hash=${this.bodyHash(body)},nonce=null,ciphertext=null,auth_tag=null
      where app_id=${key.app} and token_hash=${key.tokenHash}`;
    return "queued";
  }

  private snapshotDeliveryKey(input: unknown): (DeliveryKey & { hash: string }) | undefined {
    const snap = readOwnFields(input, ["app", "id", "to", "body"]);
    if (!snap) return;
    const info = this.resolveAppInfo(snap.app);
    const id = snap.id;
    const to = snap.to;
    const body = snap.body;
    if (!info || typeof id !== "string" || !id.startsWith(EXPECTED_INVITATION_PREFIX)
      || !validCanonicalPhone(to) || !validQueueBody(body)) return;
    const hash = id.slice(EXPECTED_INVITATION_PREFIX.length);
    if (!DIGEST.test(hash)) return;
    return { app: info.id, id, to, body, hash };
  }

  /** Admission and the subsequent durable claim both use the same app, number and immutable queue body. */
  private async delivery(tx: SQL, input: DeliveryKey & { hash: string }, claimed: boolean, now: number): Promise<ExpectedInvitationBinding | undefined> {
    const at = new Date(now);
    const recipientHash = expectedInvitationRecipientHash(this.secret, input.to);
    const [found] = await tx<{ token_hash: string }[]>`select token_hash from platform.expected_member_invitations
      where app_id=${input.app} and challenge_hash=${input.hash}`;
    if (!found || !validDigest(found.token_hash)) return;
    const key = { app: input.app, tokenHash: found.token_hash };
    const [invite] = await this.lockInvitation(tx, key, at);
    if (!invite || invite.expected_recipient_hash !== recipientHash) return;
    const expiresAt = invite.expires_at instanceof Date ? invite.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(expiresAt)) return;
    const [delivery] = await tx<QueuedRow[]>`select queued_at,attempted_at,body_hash from platform.expected_member_invitations
      where app_id=${key.app} and token_hash=${key.tokenHash} and challenge_hash=${input.hash} and queued_at is not null for update`;
    if (!delivery || delivery.body_hash !== this.bodyHash(input.body)) return;
    const queuedAt = delivery.queued_at instanceof Date ? delivery.queued_at.getTime() : Number.NaN;
    if (!validEpochMs(queuedAt) || now < queuedAt) return;
    const [outbound] = await tx<OutboundRow[]>`select status,note from platform.outbound
      where app_id=${key.app} and id=${input.id} and to_address=${input.to} and body=${input.body} and kind='transactional' and member_id is null`;
    if (!outbound || (claimed ? outbound.status !== "sending" : !["pending", "retry_scheduled", "deferred_quiet_hours"].includes(outbound.status))) return;
    const queued = delivery.attempted_at === null || (outbound.note === "receipt lookup: never admitted"
      && outbound.status === (claimed ? "sending" : "retry_scheduled"));
    const [allowed] = await tx`select recipient_hash from platform.expected_invitation_contacts
      where recipient_hash=${recipientHash} and declined_at is null for update`;
    if (!expectedInviteMayDispatch({ queued, issuerCurrent: true, recipientAllowed: !!allowed, exactPayload: true, now, expiresAt })) return;
    return { ...key, inviterMemberId: invite.inviter_member_id, expiresAt };
  }

  async currentDelivery(tx: SQL, input: DeliveryKey): Promise<ExpectedInvitationBinding | undefined> {
    const snap = this.snapshotDeliveryKey(input);
    const now = snap ? this.readNow() : undefined;
    if (!snap || now === undefined) return;
    return this.delivery(tx, snap, false, now);
  }

  /** Run after the outbound row changes to `sending`, within that same transaction and before provider I/O. */
  async markDeliveryAttempt(tx: SQL, input: DeliveryKey): Promise<boolean> {
    const snap = this.snapshotDeliveryKey(input);
    const now = snap ? this.readNow() : undefined;
    if (!snap || now === undefined) return false;
    const binding = await this.delivery(tx, snap, true, now);
    if (!binding) return false;
    const at = new Date(now);
    const recipientHash = expectedInvitationRecipientHash(this.secret, snap.to);
    const first = await tx`update platform.expected_member_invitations set attempted_at=${at}
      where app_id=${binding.app} and token_hash=${binding.tokenHash} and attempted_at is null returning token_hash`;
    if (first.length === 1) {
      await tx`update platform.expected_invitation_contacts set attempted_at=${at} where recipient_hash=${recipientHash}`;
    }
    return true;
  }

  /** Bind a verified phone and the prior attempt to the ordinary, atomic invitation redemption. */
  async verifyRecipient(tx: SQL, input: InviteKey & { to: string }): Promise<boolean> {
    const snap = readOwnFields(input, ["app", "tokenHash", "to"]);
    if (!snap) return false;
    const info = this.resolveAppInfo(snap.app);
    if (!info || !validDigest(snap.tokenHash) || !validCanonicalPhone(snap.to)) return false;
    const now = this.readNow();
    if (now === undefined) return false;
    const key = { app: info.id, tokenHash: snap.tokenHash };
    const recipientHash = expectedInvitationRecipientHash(this.secret, snap.to);
    const [invite] = await this.lockInvitation(tx, key, new Date(now));
    if (!invite || invite.expected_recipient_hash !== recipientHash) return false;
    const expiresAt = invite.expires_at instanceof Date ? invite.expires_at.getTime() : Number.NaN;
    if (!validEpochMs(expiresAt)) return false;
    const [started] = await tx`select token_hash from platform.expected_member_invitations
      where app_id=${key.app} and token_hash=${key.tokenHash} and attempted_at is not null`;
    const [allowed] = await tx`select recipient_hash from platform.expected_invitation_contacts
      where recipient_hash=${recipientHash} and declined_at is null for update`;
    return expectedInviteMayAccept({
      exactApp: true, verifiedRecipient: true, unredeemed: !!started, issuerCurrent: true, recipientAllowed: !!allowed,
      now, expiresAt,
    });
  }

  /** A signed recipient decline makes every outstanding binding to that recipient unusable across apps. */
  async decline(tx: SQL, to: string): Promise<boolean> {
    if (!validCanonicalPhone(to)) return false;
    const now = this.readNow();
    if (now === undefined) return false;
    const recipientHash = expectedInvitationRecipientHash(this.secret, to);
    const at = new Date(now);
    const rows = await tx`update platform.expected_invitation_contacts set declined_at=coalesce(declined_at,greatest(attempted_at,${at}))
      where recipient_hash=${recipientHash} and attempted_at is not null returning recipient_hash`;
    return expectedInviteMayDecline(true, rows.length === 1);
  }

  async purgeExpired(tx: SQL, app: AppId): Promise<void> {
    const info = this.resolveAppInfo(app);
    const now = info ? this.readNow() : undefined;
    if (!info || now === undefined) return;
    const windowStart = new Date(now - memberInviteWindowMs);
    await tx`delete from platform.expected_member_invitations where app_id=${info.id} and queued_at is null and expires_at<=${new Date(now)}`;
    await tx`delete from platform.expected_invitation_contacts where declined_at is null and reserved_at<=${windowStart}
      and (attempted_at is null or attempted_at<=${windowStart})`;
  }
}
