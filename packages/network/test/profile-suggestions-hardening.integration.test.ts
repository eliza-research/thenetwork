import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type {
  ProfileReviewDisconnectProof,
  ProfileReviewDisconnectRequest,
} from "../../core/src/svc/profile-review-disconnect.ts";
import type {
  ProfileReviewWithdrawalProof,
  ProfileReviewWithdrawalRequest,
} from "../../core/src/svc/profile-review-withdrawal.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import {
  parseSuggestionReview,
  renderSuggestionReview,
  reviewSuggestionMessage,
} from "../service/profile-suggestion-review.ts";
import {
  collectionProposalMatchesStoredCommand,
  ProfileSuggestions,
  type SourceSuggestion,
  type SuggestionDecision,
  type SuggestionOwner,
  type SuggestionProposal,
  type SuggestionReviewBatch,
} from "../service/profile-suggestions.ts";
import { loadSnapshot } from "../service/snapshot.ts";

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const now = Date.UTC(2026, 9, 17, 12);
const grant = { issuedAt: now };
const db = `profile_suggestions_hardening_${process.pid}`;
const base = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}`;

let sql: SQL;
let owner: SuggestionOwner;
let store: ProfileSuggestions;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const makeCandidate = (overrides: Partial<SourceSuggestion> = {}): SourceSuggestion => ({
  connectionId: "owned-google-connection",
  source: "gmail",
  observedAt: now - 1000,
  kind: "interest",
  value: "I enjoy climbing",
  tags: ["climbing"],
  confidence: 0.7,
  scope: "agent_private",
  ...overrides,
});

const makeProposal = (
  suggestions: SourceSuggestion[] = [makeCandidate()],
  retainOnDisconnect = false,
): SuggestionProposal => ({
  windowStart: now - 60_000,
  windowEnd: now,
  timezone: "America/Los_Angeles",
  allowedKinds: ["interest"],
  expiresAt: now + 60_000,
  retainOnDisconnect,
  suggestions,
});

const collectionCommandText = (id: string, proposal = makeProposal()) =>
  `collect ${id} gmail from ${new Date(proposal.windowStart).toISOString().replace(".000Z", "Z")} until ${new Date(proposal.windowEnd).toISOString().replace(".000Z", "Z")} timezone ${proposal.timezone} fields ${proposal.allowedKinds.join(",")} retain ${proposal.retainOnDisconnect ? "keep" : "delete"}`;

const reviewFacets = async () =>
  (await loadSnapshot(sql, now, { app: "ntwrk", purpose: "profile_review" })).facets;

beforeAll(async () => {
  await devPgUp();
});

beforeEach(async () => {
  await sql?.close();
  sql = new SQL(await cloneTestDb(db, { skipUp: true }));
  owner = {
    personId: randomUUID(),
    app: "ntwrk",
    chatId: "own-chat",
    userId: "own-user",
    organizationId: "own-org",
  };
  await sql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,'hardening-phone-hash')`;
  await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${owner.personId},'ntwrk','owned-member','active','Alex','{}')`;
  await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-member','ntwrk',${owner.personId},'Alex',30,'nyc','active')`;
  store = new ProfileSuggestions(sql, async () => grant);
});

afterAll(async () => {
  await sql?.close();
  const admin = new SQL(`${base}/postgres`);
  await admin.unsafe(`drop database if exists ${db} with (force)`);
  await admin.close();
});

test("acceptGrants rejects non-grant truthy objects, getter/proxy grants, out-of-range issuedAt, and concurrent cleanup cutoffs", async () => {
  const batch = (await store.propose(owner, makeProposal(), now))!;
  const decisionInput = {
    batchId: batch.id,
    revision: batch.revision,
    decisions: [{ suggestionId: batch.suggestions[0]!.id, action: "accept" as const }],
  };
  const revokedGrant = Proxy.revocable({ issuedAt: now }, {});
  revokedGrant.revoke();
  let getterReads = 0;
  const getterGrant = {};
  Object.defineProperty(getterGrant, "issuedAt", {
    enumerable: true,
    get() {
      getterReads++;
      return now;
    },
  });

  const invalidGrants: unknown[] = [
    {},
    [],
    Object.create({ issuedAt: now }),
    { issuedAt: NaN },
    { issuedAt: -1 },
    { issuedAt: MAX_EPOCH_MS + 1 },
    { issuedAt: "2026" },
    { issuedAt: now, extra: true },
    getterGrant,
    revokedGrant.proxy,
  ];

  for (const badGrant of invalidGrants) {
    const candidateStore = new ProfileSuggestions(sql, async () => badGrant as { issuedAt: number });
    expect(await candidateStore.decide(owner, decisionInput, now)).toEqual({ kind: "denied" });
  }
  expect(getterReads).toBe(0);
  expect(await reviewFacets()).toHaveLength(0);

  const revokedDuringDecide = new ProfileSuggestions(sql, async () => {
    await sql`insert into platform.profile_suggestion_connection_receipts(request_nonce,request_hash,event_id,operation,app_id,person_id,member_id,user_id,organization_id,chat_id,connection_id,revoked_at,result)
      values(${randomUUID()},${"a".repeat(64)},'revoked:decide-race','disconnect','ntwrk',${owner.personId},'owned-member',${owner.userId},${owner.organizationId},${owner.chatId},'owned-google-connection',${new Date(now)},'{}'::jsonb)`;
    return { issuedAt: now };
  });
  expect(await revokedDuringDecide.decide(owner, decisionInput, now)).toEqual({ kind: "denied" });
  expect(await reviewFacets()).toHaveLength(0);

  const reconnectedStore = new ProfileSuggestions(sql, async () => ({ issuedAt: now + 1 }));
  expect(await reconnectedStore.decide(owner, decisionInput, now)).toMatchObject({ kind: "saved" });
  expect(await reviewFacets()).toHaveLength(1);
});

test("propose rejects grant.issuedAt getter TOCTOU, out-of-range epochs, fractional timestamps, malformed claims, and non-UUID personId", async () => {
  await sql`insert into platform.profile_suggestion_connection_receipts(request_nonce,request_hash,event_id,operation,app_id,person_id,member_id,user_id,organization_id,chat_id,connection_id,revoked_at,result)
    values(${randomUUID()},${"b".repeat(64)},'revoked:toctou','disconnect','ntwrk',${owner.personId},'owned-member',${owner.userId},${owner.organizationId},${owner.chatId},'owned-google-connection',${new Date(now)},'{}'::jsonb)`;

  let grantReads = 0;
  const toctouGrant = {};
  Object.defineProperty(toctouGrant, "issuedAt", {
    enumerable: true,
    get() {
      grantReads++;
      return grantReads === 1 ? now : now + 10_000;
    },
  });
  const toctouStore = new ProfileSuggestions(sql, async () => toctouGrant as { issuedAt: number });
  expect(await toctouStore.propose(owner, makeProposal(), now)).toBeNull();
  expect(grantReads).toBe(0);

  for (const badIssuedAt of [-1, MAX_EPOCH_MS + 1, 1.5]) {
    const outOfRangeGrantStore = new ProfileSuggestions(sql, async () => ({ issuedAt: badIssuedAt }));
    expect(await outOfRangeGrantStore.propose(owner, makeProposal(), now)).toBeNull();
  }

  expect(await store.propose({ ...owner, personId: "not-a-uuid" }, makeProposal(), now)).toBeNull();
  expect(await store.propose({ ...owner, app: "unknown" as "ntwrk" }, makeProposal(), now)).toBeNull();
  expect(await store.propose({ ...owner, userId: "bad\u0000user" }, makeProposal(), now)).toBeNull();

  const revokedOwner = Proxy.revocable(owner, {});
  revokedOwner.revoke();
  expect(await store.propose(revokedOwner.proxy, makeProposal(), now)).toBeNull();

  await sql`delete from platform.profile_suggestion_connection_receipts`;

  expect(await store.propose(owner, makeProposal(), -1)).toBeNull();
  expect(await store.propose(owner, makeProposal(), now + 0.5)).toBeNull();
  expect(await store.propose(owner, makeProposal(), MAX_EPOCH_MS + 1)).toBeNull();
  expect(await store.propose(owner, { ...makeProposal(), expiresAt: MAX_EPOCH_MS + 1 }, now)).toBeNull();
  expect(await store.propose(owner, { ...makeProposal(), windowStart: now - 60_000.5 }, now)).toBeNull();
  expect(await store.propose(owner, { ...makeProposal(), windowStart: -1000, windowEnd: 1000, suggestions: [makeCandidate({ observedAt: 0 })] }, 1000)).toBeNull();
  expect(await store.propose(owner, { ...makeProposal(), allowedKinds: ["interest", "interest"] }, now)).toBeNull();

  const batchId = randomUUID();
  const text = collectionCommandText(batchId);
  await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash)
    values('msg:blooio:bad\tturn',${new Date(now)},${new Date(now)},'done','hardening-phone-hash',${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${"c".repeat(64)})`;
  await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
    values('in:blooio:bad\tturn','ntwrk','owned-member','inbound',${text},${new Date(now)})`;

  expect(
    await store.propose(owner, makeProposal(), now, {
      batchId,
      turnId: "msg:blooio:bad\tturn",
      requestSha256: "d".repeat(64),
    }),
  ).toBeNull();

  expect(
    await store.propose(owner, makeProposal(), now, {
      batchId,
      turnId: "msg:blooio:clean-turn",
      requestSha256: "d".repeat(64),
      commandSha256: "NOT_LOWER_HEX",
    }),
  ).toBeNull();

  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
});

test("decide, getPendingBatch, priorReview, deleteBatch, disconnect, and applyRetention prevent decision getter TOCTOU and malformed inputs", async () => {
  const batch = (await store.propose(owner, makeProposal(), now))!;
  const suggestionId = batch.suggestions[0]!.id;

  const deniedStore = new ProfileSuggestions(sql, async () => false);
  let actionReads = 0;
  const toctouDecision = { suggestionId } as SuggestionDecision;
  Object.defineProperty(toctouDecision, "action", {
    enumerable: true,
    get() {
      actionReads++;
      return actionReads <= 3 ? "reject" : "accept";
    },
  });
  expect(
    await deniedStore.decide(owner, { batchId: batch.id, revision: batch.revision, decisions: [toctouDecision] }, now),
  ).toEqual({ kind: "denied" });
  expect(actionReads).toBe(0);
  expect(await reviewFacets()).toHaveLength(0);

  let editReads = 0;
  const toctouEdit = { suggestionId, action: "accept" } as SuggestionDecision;
  Object.defineProperty(toctouEdit, "editedValue", {
    enumerable: true,
    get() {
      editReads++;
      return editReads <= 2 ? "I enjoy hiking" : "https://evil.example/leak";
    },
  });
  expect(
    await store.decide(owner, { batchId: batch.id, revision: batch.revision, decisions: [toctouEdit] }, now),
  ).toEqual({ kind: "denied" });
  expect(editReads).toBe(0);
  expect((await store.getPendingBatch(owner, batch.id, now))?.suggestions[0]?.value).toBe("I enjoy climbing");

  expect(await store.getPendingBatch(owner, "not-a-uuid", now)).toBeNull();
  expect(await store.getPendingBatch(owner, batch.id, MAX_EPOCH_MS + 1)).toBeNull();
  expect(
    await store.decide(
      owner,
      { batchId: "not-a-uuid", revision: 1, decisions: [{ suggestionId, action: "reject" }] },
      now,
    ),
  ).toEqual({ kind: "denied" });
  expect(
    await store.decide(
      owner,
      { batchId: batch.id, revision: 1, decisions: [{ suggestionId: "not-a-uuid", action: "reject" }] },
      now,
    ),
  ).toEqual({ kind: "denied" });

  expect(
    await store.priorReview(owner, "not-a-uuid", { turnId: "msg:blooio:one", requestSha256: "a".repeat(64) }, now),
  ).toEqual({ kind: "denied" });
  expect(
    await store.priorReview(owner, batch.id, { turnId: "msg:blooio:one", requestSha256: "not-sha256" }, now),
  ).toEqual({ kind: "denied" });
  expect(
    await store.decide(
      owner,
      { batchId: batch.id, revision: batch.revision, decisions: [{ suggestionId, action: "reject" }] },
      now,
      { turnId: "msg:blooio:one", requestSha256: "not-sha256" },
    ),
  ).toEqual({ kind: "denied" });

  expect(await store.deleteBatch(owner, "not-a-uuid")).toBe(false);
  expect(
    await store.deleteBatch(owner, batch.id, {
      claim: { turnId: "msg:blooio:one", requestSha256: "a".repeat(64) },
      now: NaN,
    }),
  ).toBe(false);
  expect(
    await store.deleteBatch(owner, batch.id, {
      claim: { turnId: "msg:blooio:one", requestSha256: "bad-hash" },
      now,
    }),
  ).toBe(false);

  const mutableFence = { now: () => NaN, valid: () => false };
  const fencedStore = new ProfileSuggestions(sql, async () => grant, undefined, mutableFence);
  mutableFence.now = () => now;
  mutableFence.valid = () => true;
  await expect(fencedStore.getPendingBatch(owner, batch.id, now)).rejects.toThrow("expired");

  await store.disconnect(owner, "bad\u0000conn");
  await store.applyRetention("invalid_app" as "ntwrk", now);
  await store.applyRetention("ntwrk", MAX_EPOCH_MS + 1);
  expect((await store.getPendingBatch(owner, batch.id, now))?.suggestions).toHaveLength(1);
});

test("collectionProposalMatchesStoredCommand fails closed on empty suggestions, toJSON spoofing, proxies, and out-of-range epochs", () => {
  const batchId = randomUUID();
  const valid = makeProposal();
  const text = collectionCommandText(batchId, valid);

  expect(collectionProposalMatchesStoredCommand(valid, text, batchId, now, now)).toBe(true);
  expect(collectionProposalMatchesStoredCommand({ ...valid, suggestions: [] }, text, batchId, now, now)).toBe(false);
  expect(collectionProposalMatchesStoredCommand(null as unknown as SuggestionProposal, text, batchId, now, now)).toBe(false);

  const revoked = Proxy.revocable(valid, {});
  revoked.revoke();
  expect(collectionProposalMatchesStoredCommand(revoked.proxy, text, batchId, now, now)).toBe(false);

  const spoofedKinds = ["goal"] as unknown as SuggestionProposal["allowedKinds"];
  Object.defineProperty(spoofedKinds, "toJSON", { value: () => ["interest"] });
  expect(
    collectionProposalMatchesStoredCommand({ ...valid, allowedKinds: spoofedKinds }, text, batchId, now, now),
  ).toBe(false);

  expect(
    collectionProposalMatchesStoredCommand(
      { ...valid, expiresAt: MAX_EPOCH_MS + 1 },
      text,
      batchId,
      MAX_EPOCH_MS - 10_000,
      MAX_EPOCH_MS - 5_000,
    ),
  ).toBe(false);
});

test("applyRevokedConnection and applyOwnerWithdrawal reject getter/proxy inputs, throwing fences, and corrupted stored cleanup receipts", async () => {
  const connectionId = randomUUID();
  const cleanOwner: SuggestionOwner = {
    personId: owner.personId,
    app: "ntwrk",
    userId: randomUUID(),
    organizationId: randomUUID(),
    chatId: `personal:${randomUUID()}`,
  };
  const seededStore = new ProfileSuggestions(sql, async () => ({ issuedAt: now - 2_000 }));
  const batch = (await seededStore.propose(
    cleanOwner,
    makeProposal([makeCandidate({ connectionId })]),
    now - 1_000,
  ))!;
  expect(batch.suggestions).toHaveLength(1);

  const cleanupStore = new ProfileSuggestions(
    sql,
    async () => false,
    async () => true,
    { now: () => now, valid: () => true },
  );

  const disconnectReq: ProfileReviewDisconnectRequest = {
    version: 1,
    operation: "disconnect",
    app: "ntwrk",
    personId: cleanOwner.personId,
    memberId: "owned-member",
    connectionId,
    revokedEventId: "revoked:1",
    requestNonce: randomUUID(),
  };
  const disconnectSha = sha256(JSON.stringify(disconnectReq));
  const disconnectProof: ProfileReviewDisconnectProof = {
    ...disconnectReq,
    purpose: "network-profile-review-revoked-owner-v1",
    requestSha256: disconnectSha,
    userId: cleanOwner.userId,
    organizationId: cleanOwner.organizationId,
    chatId: cleanOwner.chatId,
    connectionState: "revoked",
    revokedAt: now - 1_500,
    issuedAt: now,
    expiresAt: now + 10_000,
  };

  const getterProof = { ...disconnectProof };
  Object.defineProperty(getterProof, "userId", {
    enumerable: true,
    get() {
      return cleanOwner.userId;
    },
  });
  expect(await cleanupStore.applyRevokedConnection(cleanOwner, disconnectReq, getterProof, () => true)).toBeNull();
  expect(
    await cleanupStore.applyRevokedConnection(cleanOwner, disconnectReq, disconnectProof, () => {
      throw new Error("fence boom");
    }),
  ).toBeNull();

  await sql`insert into platform.profile_suggestion_connection_receipts(request_nonce,request_hash,event_id,operation,app_id,person_id,member_id,user_id,organization_id,chat_id,connection_id,revoked_at,result)
    values(${disconnectReq.requestNonce},${disconnectSha},${disconnectReq.revokedEventId},'disconnect','ntwrk',${cleanOwner.personId},'owned-member',${cleanOwner.userId},${cleanOwner.organizationId},${cleanOwner.chatId},${connectionId},${new Date(disconnectProof.revokedAt)},
    ${{ version: 1, purpose: "network-profile-review-revoked-owner-v1", counts: { pending: -1, retainedAccepted: 0, linkedFacts: 0 } }}::jsonb)`;
  expect(await cleanupStore.applyRevokedConnection(cleanOwner, disconnectReq, disconnectProof, () => true)).toBeNull();

  const withdrawalReq: ProfileReviewWithdrawalRequest = {
    version: 2,
    operation: "withdraw",
    app: "ntwrk",
    personId: cleanOwner.personId,
    memberId: "owned-member",
    connectionId,
    withdrawalId: randomUUID(),
    requestNonce: randomUUID(),
  };
  const cmdText = "Stop using Gmail to learn about me";
  const withdrawalSha = sha256(JSON.stringify(withdrawalReq));
  const withdrawalProof: ProfileReviewWithdrawalProof = {
    ...withdrawalReq,
    purpose: "network-profile-review-withdrawal-v2",
    requestSha256: withdrawalSha,
    userId: cleanOwner.userId,
    organizationId: cleanOwner.organizationId,
    chatId: cleanOwner.chatId,
    cutoffAt: now - 1_500,
    issuedAt: now,
    expiresAt: now + 10_000,
    channel: "blooio",
    messageId: "withdrawal-hardening",
    commandSha256: sha256(cmdText),
  };
  await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash)
    values('msg:blooio:withdrawal-hardening',${new Date(now - 1_500)},${new Date(now - 1_500)},'done','hardening-phone-hash',${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${"e".repeat(64)})`;
  await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
    values('in:blooio:withdrawal-hardening','ntwrk','owned-member','inbound',${cmdText},${new Date(now - 1_500)})`;

  const getterWithdrawalReq = { ...withdrawalReq };
  Object.defineProperty(getterWithdrawalReq, "operation", {
    enumerable: true,
    get() {
      return "withdraw";
    },
  });
  expect(
    await cleanupStore.applyOwnerWithdrawal(cleanOwner, getterWithdrawalReq, withdrawalProof, () => true),
  ).toBeNull();

  expect(
    await cleanupStore.applyOwnerWithdrawal(cleanOwner, withdrawalReq, withdrawalProof, () => true),
  ).toEqual({ pending: 0, retainedAccepted: 0, linkedFacts: 0 });
});

test("renderSuggestionReview, parseSuggestionReview, and reviewSuggestionMessage enforce single-read snapshots and Date bounds", async () => {
  const batch = (await store.propose(owner, makeProposal(), now))!;
  const command = `accept ${batch.id}.${batch.revision} 1 private`;

  expect(renderSuggestionReview({ ...batch, expiresAt: MAX_EPOCH_MS + 1 }, owner, now)).toBeNull();
  expect(renderSuggestionReview({ ...batch, windowStart: NaN }, owner, now)).toBeNull();
  expect(
    renderSuggestionReview(
      { ...batch, suggestions: [{ ...batch.suggestions[0]!, observedAt: -1 }] },
      owner,
      now,
    ),
  ).toBeNull();
  expect(
    renderSuggestionReview(
      { ...batch, suggestions: [{ ...batch.suggestions[0]!, scope: "public" as "agent_private" }] },
      owner,
      now,
    ),
  ).toBeNull();
  expect(renderSuggestionReview({ ...batch, timezone: "UTC\nInjected line" }, owner, now)).toBeNull();

  let valueReads = 0;
  const getterItem = { ...batch.suggestions[0]! };
  Object.defineProperty(getterItem, "value", {
    enumerable: true,
    get() {
      valueReads++;
      return valueReads === 1 ? "I enjoy climbing" : "I enjoy climbing\nInjected command";
    },
  });
  expect(renderSuggestionReview({ ...batch, suggestions: [getterItem] }, owner, now)).toBeNull();
  expect(valueReads).toBe(0);

  const revokedBatch = Proxy.revocable(batch, {});
  revokedBatch.revoke();
  expect(renderSuggestionReview(revokedBatch.proxy, owner, now)).toBeNull();
  expect(parseSuggestionReview(command, revokedBatch.proxy, owner, now)).toBeNull();
  expect(parseSuggestionReview(null as unknown as string, batch, owner, now)).toBeNull();

  const mismatchedStore = {
    getPendingBatch: async (): Promise<SuggestionReviewBatch | null> => ({ ...batch, id: randomUUID() }),
    decide: store.decide.bind(store),
  };
  expect(await reviewSuggestionMessage(mismatchedStore, owner, batch.id, command, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, "not-a-uuid", command, now)).toBeNull();
});
