// spec/profileSuggestionReview.md, "Story: Review suggestions before they change my profile"
// spec/profileSuggestionSource.md, "Story: Collect suggestions from sources I authorized"
import { serveHttp } from "../../core/src/runtime/http.ts";
import { buildWorld, resolveConfig, localEmbed } from "@thenetwork/engine";
import { parseNetworkCollectionCommand, hashNetworkCollectionSelection, type NetworkCollectionSelection } from "../../core/src/svc/learning-collection-command.ts";
import { COLLECTION_COMMAND_VECTORS } from "./fixtures/learning-collection-command-vectors.ts";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { createHash, randomUUID } from "node:crypto";
import { cloneTestDb, devPgUp, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { ProfileSuggestions, type SuggestionOwner, type SourceSuggestion, type SuggestionAuthorization } from "../service/profile-suggestions.ts";
import { ProfileFactEdits } from "../service/profile-fact-edits.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { APPS } from "../../platform/src/apps.ts";
import { SimClock } from "@thenetwork/core";
import { NetworkService } from "../service/service.ts";
import { renderSuggestionReview, reviewSuggestionMessage } from "../service/profile-suggestion-review.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { SUGGESTION_PATH, type SuggestionIdentityResolver, type SuggestionTurnIdentity } from "../service/profile-suggestion-endpoint.ts";
import { cloudProfileReviewOwner } from "../service/cloud-profile-review-owner.ts";
import { PROFILE_REVIEW_OWNER_PATH, parseProfileReviewOwnerRequest } from "../../core/src/svc/profile-review-owner.ts";
import { PROFILE_REVIEW_SOURCE_PATH, parseProfileReviewSourceRequest, type ProfileReviewSourceRequest } from "../../core/src/svc/profile-review-source.ts";
import { profileReviewFactory, profileReviewFromEnv } from "../service/profile-review-factory.ts";
import type { NetworkRoutePolicy } from "../service/route-authority.ts";
import { LEARNING_CONSENT_CONTEXT_PATH, parseLearningConsentContextProof, type LearningConsentContextRequest, NETWORK_LEARNING_ENTRY_SELECTION_SHA256 } from "../../core/src/svc/learning-consent-context.ts";

const now = Date.UTC(2026, 9, 17, 12);
const grant = { issuedAt: now };
const db = `profile_suggestions_${process.pid}`;
const base = `postgres://${process.env.USER ?? "postgres"}@localhost:${DEV_PG_PORT}`;
let sql: SQL;
let active = true;
let owner: SuggestionOwner;
let store: ProfileSuggestions;
const candidate = (): SourceSuggestion => ({ connectionId: "owned-google-connection", source: "gmail", observedAt: now - 1000,
  kind: "interest", value: "I enjoy climbing", tags: ["climbing"], confidence: 0.7, scope: "agent_private" });
const input = (suggestions = [candidate()], retainOnDisconnect = false) => ({ windowStart: now - 60_000, windowEnd: now,
  timezone: "America/Los_Angeles", allowedKinds: ["interest" as const], expiresAt: now + 60_000, retainOnDisconnect, suggestions });
const collectionText = (id: string, proposal = input()) => `collect ${id} gmail from ${new Date(proposal.windowStart).toISOString().replace(".000Z", "Z")} until ${new Date(proposal.windowEnd).toISOString().replace(".000Z", "Z")} timezone ${proposal.timezone} fields ${proposal.allowedKinds.join(",")} retain ${proposal.retainOnDisconnect ? "keep" : "delete"}`;
// This helper is an owned profile review, never a matcher/background snapshot.
const facets = async () => (await loadSnapshot(sql, now, { app: "ntwrk", purpose: "profile_review" })).facets;

beforeAll(async () => { await devPgUp(); });
beforeEach(async () => {
  await sql?.close();
  sql = new SQL(await cloneTestDb(db, { skipUp: true }));
  owner = { personId: randomUUID(), app: "ntwrk", chatId: "own-chat", userId: "own-user", organizationId: "own-org" };
  await sql`insert into platform.people(id,lowest_age,phone_hash) values(${owner.personId},30,'fixture-phone-hash')`;
  await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${owner.personId},'ntwrk','owned-member','active','Alex','{}')`;
  await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-member','ntwrk',${owner.personId},'Alex',30,'nyc','active')`;
  active = true;
  store = new ProfileSuggestions(sql, async (who, consent) => active && who.userId === owner.userId && who.organizationId === owner.organizationId && consent.connectionId === "owned-google-connection" && consent.allowedKinds.every(k => k === "interest") && grant);
});
afterAll(async () => {
  await sql.close();
  const admin = new SQL(`${base}/postgres`);
  await admin.unsafe(`drop database ${db}`);
  await admin.close();
});

test("pending data never enters the canonical snapshot; exact review promotes source and observation time", async () => {
  const b = (await store.propose(owner, input(), now))!;
  expect(b.retainOnDisconnect).toBe(false);
  expect(await facets()).toHaveLength(0);
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toMatchObject({ kind: "saved" });
  expect(await facets()).toEqual([expect.objectContaining({ value: "I enjoy climbing", source: "gmail", provenance: "inferred", inferred: true,
    confirmedByMember: true, observedAt: now - 1000, scope: "agent_private" })]);
  expect((await sql`select value,tags,status from platform.profile_suggestions`)[0]).toMatchObject({ value: null, tags: [], status: "accepted" });
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
  expect(await facets()).toHaveLength(1);
});

test("an accepted future Calendar suggestion appears in the member's saved facts", async () => {
  const calendar: SourceSuggestion = { ...candidate(), source: "google_calendar", observedAt: now + 3_600_000,
    value: "I enjoy group walks", tags: ["walking"] };
  const b = (await store.propose(owner, { ...input([candidate(), calendar]), windowEnd: now + 7_200_000 }, now))!;
  for (const s of b.suggestions) {
    const [row] = await sql`select revision from platform.profile_suggestion_batches where id=${b.id}`;
    expect(await store.decide(owner, { batchId: b.id, revision: row.revision,
      decisions: [{ suggestionId: s.id, action: "accept" }] }, now)).toMatchObject({ kind: "saved" });
  }
  const listed = await sql.begin(tx => new ProfileFactEdits("fixture-secret", () => now).list(tx, { app: "ntwrk", memberId: "owned-member" }));
  expect(listed.facts.map(f => f.value).sort()).toEqual(["I enjoy climbing", "I enjoy group walks"]);
});

test("a selected future Calendar event retains its time without allowing future Gmail or out-of-window events", async () => {
  const eventStart = now + 3_600_000;
  const calendar: SourceSuggestion = { ...candidate(), source: "google_calendar", observedAt: eventStart,
    value: "I enjoy group walks", tags: ["walking"] };
  const selected = { ...input([candidate(), calendar]), windowEnd: eventStart + 1000 };
  const batch = await store.propose(owner, selected, now);
  expect(batch?.suggestions).toHaveLength(2);
  expect(batch?.suggestions.find(s => s.source === "google_calendar")?.observedAt).toBe(eventStart);
  const [stored] = await sql`select observed_at from platform.profile_suggestions where batch_id=${batch!.id} and source='google_calendar'`;
  expect(new Date(stored.observed_at).getTime()).toBe(eventStart);
  expect(await store.propose(owner, { ...selected, suggestions: [{ ...candidate(), observedAt: eventStart }] }, now)).toBeNull();
  expect(await store.propose(owner, { ...selected, suggestions: [{ ...calendar, observedAt: selected.windowEnd }] }, now)).toBeNull();
  expect(await store.propose(owner, { ...selected, suggestions: [{ ...calendar, observedAt: selected.windowEnd + 1 }] }, now)).toBeNull();
  expect(await store.propose(owner, { ...selected, suggestions: [{ ...calendar, observedAt: selected.windowStart - 1 }] }, now)).toBeNull();
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(1);
});

test("wrong owner, organization, chat, app and stale revisions do not promote data", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const decision = { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" as const }] };
  for (const wrong of [{ userId: "other" }, { organizationId: "other" }, { chatId: "other" }, { app: "friendship" as const }, { personId: randomUUID() }]) {
    expect(await store.getPendingBatch({ ...owner, ...wrong }, b.id, now)).toBeNull();
    expect(await store.decide({ ...owner, ...wrong }, decision, now)).toEqual({ kind: "denied" });
  }
  expect(await store.decide(owner, { ...decision, revision: 99 }, now)).toEqual({ kind: "denied" });
  expect(await facets()).toHaveLength(0);
});

test("edit and scope changes require a new preview and later exact approval; mixed invalid decisions are atomic", async () => {
  const b = (await store.propose(owner, input([candidate(), { ...candidate(), value: "I enjoy hiking", tags: ["hiking"] }]), now))!;
  const id = b.suggestions[0]!.id;
  const changed = await store.decide(owner, { batchId: b.id, revision: b.revision,
    decisions: [{ suggestionId: id, action: "accept", editedValue: "I enjoy outdoor climbing", scope: "matchable" }] }, now);
  expect(changed.kind).toBe("preview");
  expect(await facets()).toHaveLength(0);
  if (changed.kind !== "preview") throw new Error("preview missing");
  expect(changed.batch.revision).toBe(b.revision + 1);
  expect(await store.decide(owner, { batchId: b.id, revision: changed.batch.revision, decisions: [
    { suggestionId: id, action: "accept" }, { suggestionId: randomUUID(), action: "reject" }] }, now)).toEqual({ kind: "denied" });
  expect(await facets()).toHaveLength(0);
  expect(await store.decide(owner, { batchId: b.id, revision: changed.batch.revision, decisions: [
    { suggestionId: id, action: "accept" }, { suggestionId: b.suggestions[1]!.id, action: "reject" }] }, now)).toMatchObject({ kind: "saved" });
  expect(await facets()).toEqual([expect.objectContaining({ value: "I enjoy outdoor climbing", scope: "matchable", tags: [] })]);
});

test("rejection and expiry wipe pending content without canonical facts", async () => {
  const b = (await store.propose(owner, input(), now))!;
  await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "reject" }] }, now);
  const e = (await store.propose(owner, input(), now))!;
  expect(await store.getPendingBatch(owner, e.id, e.expiresAt)).toBeNull();
  expect(await store.decide(owner, { batchId: e.id, revision: e.revision, decisions: [{ suggestionId: e.suggestions[0]!.id, action: "accept" }] }, e.expiresAt)).toEqual({ kind: "denied" });
  expect(await facets()).toHaveLength(0);
  expect((await sql`select value from platform.profile_suggestions`).every((r: any) => r.value === null)).toBe(true);
});

test("revoked source cannot propose or accept; disconnect respects the explicit retained-fact choice", async () => {
  const b = (await store.propose(owner, input(), now))!;
  active = false;
  expect(await store.propose(owner, input(), now)).toBeNull();
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
  await store.disconnect(owner, "owned-google-connection");
  expect((await store.getPendingBatch(owner, b.id, now))?.suggestions).toHaveLength(0);
  active = true;
  for (const retain of [false, true]) {
    const x = (await store.propose(owner, input([candidate()], retain), now))!;
    await store.decide(owner, { batchId: x.id, revision: x.revision, decisions: [{ suggestionId: x.suggestions[0]!.id, action: "accept" }] }, now);
  }
  active = false;
  await store.disconnect(owner, "owned-google-connection");
  expect(await facets()).toHaveLength(1);
});

test("deleting a batch and leaving the app remove only linked derived facts", async () => {
  const b = (await store.propose(owner, input(), now))!;
  await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now);
  await sql`insert into network.facets(id,app_id,member_id,kind,value,privacy_scope,provenance) values('unrelated','ntwrk','owned-member','interest','hiking','matchable','said')`;
  expect(await store.deleteBatch(owner, b.id)).toBe(true);
  expect((await facets()).map(f => f.id)).toEqual(["unrelated"]);
  const c = (await store.propose(owner, input(), now))!;
  await store.decide(owner, { batchId: c.id, revision: c.revision, decisions: [{ suggestionId: c.suggestions[0]!.id, action: "accept" }] }, now);
  await new PgPeopleStore(sql).forgetMembership(owner.personId, owner.app, now);
  expect(await sql`select 1 from platform.profile_suggestion_batches`).toHaveLength(0);
  expect((await sql`select id from network.facets order by id`).map((r: any) => r.id)).toEqual(["unrelated"]);
});

test("no default data window, retention choice, contact details or sensitive inference is accepted", async () => {
  for (const value of ["email alex@example.test", "phone +12125550100", "health cancer", "https://example.test/private", "I enjoy\nclimbing", "I enjoy\u0000climbing"]) {
    expect(await store.propose(owner, input([{ ...candidate(), value }]), now)).toBeNull();
  }
  expect(await store.propose(owner, { ...input(), windowStart: -Infinity }, now)).toBeNull();
  expect(await store.propose(owner, { ...input(), retainOnDisconnect: undefined as never }, now)).toBeNull();
  expect(await store.propose(owner, input([{ ...candidate(), tags: ["health:cancer"] }]), now)).toBeNull();
  expect(await sql`select 1 from platform.profile_suggestion_batches`).toHaveLength(0);
});

test("the authorizer receives the exact chosen window, fields and retention; future calendar windows are not observation times", async () => {
  const seen: unknown[] = [];
  const restricted = new ProfileSuggestions(sql, async (_owner, consent) => { seen.push(consent); return consent.windowEnd === now + 86_400_000 && !consent.retainOnDisconnect && grant; });
  expect(await restricted.propose(owner, input(), now)).toBeNull();
  const eventStart = now + 3_600_000;
  const b = await restricted.propose(owner, { ...input([{ ...candidate(), source: "google_calendar", observedAt: eventStart }]), windowStart: now, windowEnd: now + 86_400_000 }, now);
  expect(b?.windowEnd).toBe(now + 86_400_000);
  expect(b?.suggestions[0]?.source).toBe("google_calendar");
  expect(b?.suggestions[0]?.observedAt).toBe(eventStart);
  expect(seen[1]).toMatchObject({ windowStart: now, windowEnd: now + 86_400_000, allowedKinds: ["interest"], retainOnDisconnect: false });
});

test("simultaneous approvals create one fact; a database failure rolls promotion back", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const decision = { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" as const }] };
  const results = await Promise.all([store.decide(owner, decision, now), store.decide(owner, decision, now)]);
  expect(results.map(r => r.kind).sort()).toEqual(["denied", "saved"]);
  expect(await facets()).toHaveLength(1);
  const c = (await store.propose(owner, input(), now))!;
  await sql.unsafe(`create function platform.fail_review_fixture() returns trigger language plpgsql as $$ begin if new.status='accepted' then raise exception 'fixture failure'; end if; return new; end $$`);
  await sql.unsafe(`create trigger fail_review_fixture before update on platform.profile_suggestions for each row execute function platform.fail_review_fixture()`);
  await expect(store.decide(owner, { batchId: c.id, revision: c.revision, decisions: [{ suggestionId: c.suggestions[0]!.id, action: "accept" }] }, now)).rejects.toThrow("fixture failure");
  expect(await facets()).toHaveLength(1);
  expect((await store.getPendingBatch(owner, c.id, now))?.revision).toBe(c.revision);
});

test("row-level app isolation and full account deletion cover private review records", async () => {
  const b = (await store.propose(owner, input(), now))!;
  await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now);
  await sql.begin(async tx => {
    await tx.unsafe("set local role network_service");
    await tx`select set_config('app.app_id','friendship',true)`;
    expect(await tx`select id from platform.profile_suggestion_batches`).toHaveLength(0);
    expect(await tx`select id from platform.profile_suggestions`).toHaveLength(0);
  });
  await new PgPeopleStore(sql).deleteAll(owner.personId, "+12125550100", "fixture-phone-hash", now);
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  expect(await sql`select id from platform.profile_suggestions`).toHaveLength(0);
  expect(await facets()).toHaveLength(0);
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
});

test("source disconnect clears every owned chat even after STOP without deleting retained facts", async () => {
  const otherChat = { ...owner, chatId: "another-chat" };
  const b = (await store.propose(otherChat, input(), now))!;
  await store.decide(otherChat, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now);
  await store.propose(otherChat, input(), now);
  await sql`update network.members set opted_out=true where id='owned-member'`;
  await sql`update platform.memberships set state='paused' where person_id=${owner.personId}`;
  await store.disconnect(owner, "owned-google-connection");
  expect(await facets()).toHaveLength(0);
  expect((await sql`select value,status from platform.profile_suggestions`).every((r: any) => r.value === null && r.status === 'withdrawn')).toBe(true);
});

test("expired decisions and periodic cleanup erase pending values without waiting for another preview", async () => {
  const a = (await store.propose(owner, input(), now))!;
  await store.propose(owner, input(), now);
  expect(await store.decide(owner, { batchId: a.id, revision: a.revision, decisions: [{ suggestionId: a.suggestions[0]!.id, action: "accept" }] }, a.expiresAt)).toEqual({ kind: "denied" });
  expect((await sql`select value from platform.profile_suggestions where batch_id=${a.id}`)[0].value).toBeNull();
  await store.applyRetention(owner.app, a.expiresAt);
  expect((await sql`select value,status from platform.profile_suggestions`).every((r: any) => r.value === null && r.status === 'expired')).toBe(true);
  expect(await facets()).toHaveLength(0);
});

test("iMessage review adapter uses the actual store and never accepts an edit or scope change implicitly", async () => {
  const b = (await store.propose(owner, input(), now))!;
  expect(renderSuggestionReview(b, owner, now)).toContain("remove these accepted facts");
  expect(await reviewSuggestionMessage(store, { ...owner, userId: "other" }, b.id, `accept ${b.id}.${b.revision} 1 private`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b.id, "yes", now)).toBeNull();
  const edited = await reviewSuggestionMessage(store, owner, b.id, `edit ${b.id}.${b.revision} 1: I enjoy indoor climbing`, now);
  expect(edited?.kind).toBe("preview");
  expect(await facets()).toHaveLength(0);
  if (edited?.kind !== "preview") throw new Error("edit preview missing");
  expect(await reviewSuggestionMessage(store, owner, b.id, `accept ${b.id}.${b.revision} 1 private`, now)).toBeNull();
  const scoped = await reviewSuggestionMessage(store, owner, b.id, `accept ${b.id}.${edited.batch.revision} 1 matching`, now);
  expect(scoped?.kind).toBe("preview");
  expect(await facets()).toHaveLength(0);
  if (scoped?.kind !== "preview") throw new Error("scope preview missing");
  expect(await reviewSuggestionMessage(store, owner, b.id, `accept ${b.id}.${scoped.batch.revision} 1 matching`, now)).toMatchObject({ kind: "saved" });
  expect(await facets()).toEqual([expect.objectContaining({ value: "I enjoy indoor climbing", source: "gmail", inferred: true, confirmedByMember: true,
    observedAt: now - 1000, scope: "matchable", tags: [] })]);
});

test("suggestion review commands typed as sentences with a final mark decide while questions and extra words do not", async () => {
  const b1 = (await store.propose(owner, input(), now))!;
  const t1 = `${b1.id}.${b1.revision}`;
  expect(await reviewSuggestionMessage(store, owner, b1.id, `reject ${t1} 1?`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b1.id, `Accept ${t1} 1 private?`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b1.id, `reject ${t1} 1 matching`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b1.id, `accept ${t1} 1 shareable`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b1.id, `"reject ${t1} 1"`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b1.id, `reject ${t1} 1 please`, now)).toBeNull();
  expect(await reviewSuggestionMessage(store, owner, b1.id, `Reject ${t1} 1.`, now)).toMatchObject({ kind: "saved", rejected: [b1.suggestions[0]!.id] });

  const b2 = (await store.propose(owner, input(), now + 1))!;
  const edited = await reviewSuggestionMessage(store, owner, b2.id, `Edit ${b2.id}.${b2.revision} 1: I enjoy hiking`, now + 1);
  expect(edited?.kind).toBe("preview");
  if (edited?.kind !== "preview") throw new Error("edit preview missing");
  expect(await reviewSuggestionMessage(store, owner, b2.id, `Accept ${b2.id}.${edited.batch.revision} 1 private!`, now + 1)).toMatchObject({ kind: "saved" });
  expect(await facets()).toEqual([expect.objectContaining({ value: "I enjoy hiking", scope: "agent_private" })]);
});

test("the normal service purge expires prior suggestions even after source authorization is disabled", async () => {
  await store.propose(owner, input(), now);
  const service = new NetworkService({ url: `${base}/${db}`, clock: new SimClock(now + 60_000), env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc" }], log: () => {} });
  try {
    await service.purge();
    expect((await sql`select value,status from platform.profile_suggestions`)[0]).toMatchObject({ value: null, status: "expired" });
    expect(await facets()).toHaveLength(0);
  } finally { await service.close(); }
});

test("invalid clocks cannot bypass expiry or promote a fact", async () => {
  const b = (await store.propose(owner, input(), now))!;
  expect(await store.getPendingBatch(owner, b.id, NaN)).toBeNull();
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, NaN)).toEqual({ kind: "denied" });
  expect(await facets()).toHaveLength(0);
});

test("a canonical ban blocks promotion but permits deleting owned suggestions", async () => {
  const b = (await store.propose(owner, input(), now))!;
  await sql`insert into platform.bans(id,scope,person_id,reason,banned_by) values('fixture-ban','person',${owner.personId},'fixture','fixture')`;
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
  expect(await store.deleteBatch(owner, b.id)).toBe(true);
  expect(await store.propose(owner, input(), now)).toBeNull();
  expect(await facets()).toHaveLength(0);
});

test("a STOP in the consent ledger stops collection and acceptance before its projection reaches the member row", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const accept = { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" as const }] };
  await sql`insert into platform.phone_identities(e164,person_id,verified_at,method) values('+12125550100',${owner.personId},${new Date(now)},'inbound_message')`;
  await sql`insert into platform.consent_events(e164,app_id,state,source,at) values('+12125550100',null,'opted_out','fixture',${new Date(now)})`;
  expect((await sql`select opted_out from network.members where id='owned-member'`)[0].opted_out).toBe(false);
  expect(await store.propose(owner, input(), now)).toBeNull();
  expect(await store.decide(owner, accept, now)).toEqual({ kind: "denied" });
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(1);
  expect(await facets()).toHaveLength(0);
  await sql`insert into platform.consent_events(e164,app_id,state,source,at) values('+12125550100','ntwrk','opted_in','fixture',${new Date(now + 1)})`;
  expect(await store.decide(owner, accept, now)).toMatchObject({ kind: "saved" });
  expect(await facets()).toHaveLength(1);
});

test("a ban by phone or a hold that lands during the Cloud source calls stops the commit", async () => {
  await sql`insert into platform.phone_identities(e164,person_id,verified_at,method) values('+12125550100',${owner.personId},${new Date(now)},'inbound_message')`;
  const racing = (act: () => Promise<unknown>) => new ProfileSuggestions(sql, async () => { await act(); return grant; });
  const banned = racing(() => sql`insert into platform.bans(id,scope,phone_hash,reason,banned_by) values('race-ban','phone','fixture-phone-hash','fixture','fixture')`);
  expect(await banned.propose(owner, input(), now)).toBeNull();
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  await sql`delete from platform.bans`;
  const b = (await store.propose(owner, input(), now))!;
  const held = racing(() => sql`update platform.phone_identities set hold='recycled_number' where person_id=${owner.personId}`);
  expect(await held.decide(owner, { batchId: b.id, revision: b.revision, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
  expect(await facets()).toHaveLength(0);
  expect((await sql`select status from platform.profile_suggestions`)[0].status).toBe("proposed");
});

test("collection asks Cloud once for each distinct source and connection, not once for each suggestion", async () => {
  const asked: string[] = [];
  const counting = new ProfileSuggestions(sql, async (_who, consent) => { asked.push(`${consent.source}:${consent.connectionId}`); return grant; });
  const calendar: SourceSuggestion = { ...candidate(), source: "google_calendar", value: "I enjoy group walks", tags: ["walking"] };
  const b = await counting.propose(owner, input([candidate(), { ...candidate(), value: "I enjoy hiking", tags: ["hiking"] }, calendar]), now);
  expect(b?.suggestions).toHaveLength(3);
  expect(asked.sort()).toEqual(["gmail:owned-google-connection", "google_calendar:owned-google-connection"]);
});

test("a saved batch with a future Calendar event start renders for review, so the member is never told that nothing was saved", async () => {
  const eventStart = now + 3_600_000;
  const calendar: SourceSuggestion = { ...candidate(), source: "google_calendar", observedAt: eventStart, value: "I enjoy group walks", tags: ["walking"] };
  const b = (await store.propose(owner, { ...input([calendar]), windowEnd: eventStart + 1000 }, now))!;
  const text = renderSuggestionReview(b, owner, now);
  expect(text).toContain("nothing saved yet");
  expect(text).toContain("Calendar; observed");
  const reject = await reviewSuggestionMessage(store, owner, b.id, `reject ${b.id}.${b.revision} 1`, now);
  expect(reject).toMatchObject({ kind: "saved", rejected: [b.suggestions[0]!.id] });
});

test("leaving deletes the private suggestion batches with the member, even when the membership removal then fails", async () => {
  await store.propose(owner, input(), now);
  await sql`insert into platform.phone_identities(e164,person_id,verified_at,method) values('+12125550100',${owner.personId},${new Date(now - 1000)},'inbound_message')`;
  await sql.unsafe(`create function platform.fail_membership_removal() returns trigger language plpgsql as $$ begin if new.state='removed' then raise exception 'fixture crash'; end if; return new; end $$;
    create trigger fail_membership_removal before update on platform.memberships for each row execute function platform.fail_membership_removal()`);
  const service = new NetworkService({ url: `${base}/${db}`, clock: new SimClock(now), env: { PLATFORM_ENV: "dev" }, networks: [{ id: "ntwrk:nyc" }], log: () => {} });
  try {
    await expect(service.accounts.leave(APPS.ntwrk, { e164: "+12125550100", personId: owner.personId })).rejects.toThrow("fixture crash");
    expect((await sql`select state from platform.memberships where person_id=${owner.personId}`)[0].state).toBe("active");
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
    expect(await sql`select id from platform.profile_suggestions`).toHaveLength(0);
  } finally { await service.close(); }
});

test("a STOP projection during the Cloud source calls does not wait for them, and the collection or acceptance then stops", async () => {
  const projected: string[] = [];
  const project = (state: string, optedOut: boolean) => sql.begin(async t => {
    await t`set local lock_timeout = '2s'`;
    await t`update platform.memberships set state=${state} where person_id=${owner.personId} and app_id='ntwrk'`;
    await t`update network.members set opted_out=${optedOut} where app_id='ntwrk' and id='owned-member'`;
  });
  const stopDuringCall = new ProfileSuggestions(sql, async () => {
    await project("paused", true).then(() => projected.push("projected"), () => projected.push("waited"));
    return grant;
  });
  expect(await stopDuringCall.propose(owner, input(), now)).toBeNull();
  expect(projected).toEqual(["projected"]);
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  await project("active", false);
  const b = (await store.propose(owner, input(), now))!;
  expect(await stopDuringCall.decide(owner, { batchId: b.id, revision: b.revision,
    decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
  expect(projected).toEqual(["projected", "projected"]);
  expect(await facets()).toHaveLength(0);
  expect((await sql`select status from platform.profile_suggestions`)[0].status).toBe("proposed");
});

test("a disconnect or withdrawal that commits during the Cloud source calls stops the collection that its cutoff covers", async () => {
  const revokedDuringCall = new ProfileSuggestions(sql, async () => {
    await sql`insert into platform.profile_suggestion_connection_receipts(request_nonce,request_hash,event_id,operation,app_id,person_id,member_id,user_id,organization_id,chat_id,connection_id,revoked_at,result)
      values(${randomUUID()},${"a".repeat(64)},'revoked:race','disconnect','ntwrk',${owner.personId},'owned-member',${owner.userId},${owner.organizationId},${owner.chatId},'owned-google-connection',${new Date(now)},'{}'::jsonb)`;
    return grant;
  });
  expect(await revokedDuringCall.propose(owner, input(), now)).toBeNull();
  await sql`delete from platform.profile_suggestion_connection_receipts`;
  const withdrawnDuringCall = new ProfileSuggestions(sql, async () => {
    await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash,action_receipts)
      values('msg:blooio:withdrawal-race',${new Date(now)},${new Date(now)},'done','fixture-phone-hash',${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${"b".repeat(64)},
        ${{ [`profile-withdrawal-v2:${randomUUID()}`]: { state: "completed", operation: "withdraw", app: "ntwrk", connectionId: "owned-google-connection", cutoffAt: now } }}::jsonb)`;
    return grant;
  });
  expect(await withdrawnDuringCall.propose(owner, input(), now)).toBeNull();
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  const reconnected = new ProfileSuggestions(sql, async () => ({ issuedAt: now + 1 }));
  expect(await reconnected.propose(owner, input(), now)).not.toBeNull();
});

test("retention removes finished suggestions and empty batches after the platform cutoff and keeps accepted facts", async () => {
  const second: SourceSuggestion = { ...candidate(), value: "I enjoy hiking", tags: ["hiking"] };
  const kept = (await store.propose(owner, input([candidate(), second]), now))!;
  expect(await store.decide(owner, { batchId: kept.id, revision: kept.revision, decisions: [
    { suggestionId: kept.suggestions[0]!.id, action: "accept" }, { suggestionId: kept.suggestions[1]!.id, action: "reject" }] }, now)).toMatchObject({ kind: "saved" });
  const rejected = (await store.propose(owner, input(), now))!;
  expect(await store.decide(owner, { batchId: rejected.id, revision: rejected.revision,
    decisions: [{ suggestionId: rejected.suggestions[0]!.id, action: "reject" }] }, now)).toMatchObject({ kind: "saved" });
  await store.propose(owner, input(), now);
  const cutoffEdge = kept.expiresAt + 172_800_000;
  await store.applyRetention(owner.app, cutoffEdge);
  expect(await sql`select id from platform.profile_suggestions where status in ('rejected','expired')`).toHaveLength(3);
  await store.applyRetention(owner.app, cutoffEdge + 1);
  expect((await sql<{ id: string; status: string }[]>`select id,status from platform.profile_suggestions`).map(r => r.status)).toEqual(["accepted"]);
  expect((await sql<{ id: string }[]>`select id from platform.profile_suggestion_batches`).map(r => r.id)).toEqual([kept.id]);
  expect(await facets()).toHaveLength(1);
});

test("retention removes an accepted suggestion whose saved fact another path deleted, after the platform cutoff", async () => {
  const b = (await store.propose(owner, input(), now))!;
  expect(await store.decide(owner, { batchId: b.id, revision: b.revision,
    decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" }] }, now)).toMatchObject({ kind: "saved" });
  const [accepted] = await sql`select fact_id from platform.profile_suggestions where batch_id=${b.id}`;
  await sql`delete from network.facets where id=${accepted.fact_id}`;
  expect(await sql`select status,fact_id from platform.profile_suggestions where batch_id=${b.id}`).toEqual([{ status: "accepted", fact_id: null }]);
  const cutoffEdge = b.expiresAt + 172_800_000;
  await store.applyRetention(owner.app, cutoffEdge);
  expect(await sql`select status from platform.profile_suggestions where batch_id=${b.id}`).toEqual([{ status: "accepted" }]);
  await store.applyRetention(owner.app, cutoffEdge + 1);
  expect(await sql`select id from platform.profile_suggestions where batch_id=${b.id}`).toEqual([]);
  expect(await sql`select id from platform.profile_suggestion_batches where id=${b.id}`).toEqual([]);
});

const httpSecret = "local-suggestion-review-fixture-secret-only";
async function storedTurn(messageId: string, text: string, app = "ntwrk", memberId = "owned-member", senderHash = "fixture-phone-hash") {
  await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash)
    values(${`msg:blooio:${messageId}`},${new Date(now)},${new Date(now)},'done',${senderHash},${{ outcome: "open", app, memberId }}::jsonb,
      ${createHash('sha256').update(`synthetic-signed-${messageId}`).digest('hex')})`;
  await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
    values(${`in:blooio:${messageId}`},${app},${memberId},'inbound',${text},${new Date(now)})`;
}
async function reviewHttp(resolveIdentity?: SuggestionIdentityResolver, authorizeSource?: SuggestionAuthorization, routePolicy?: NetworkRoutePolicy,
  bootstrapEnv?: Record<string, string>) {
  const clock = new SimClock(now);
  const service = new NetworkService({ url: `${base}/${db}`, clock, env: { PLATFORM_ENV: routePolicy ? "staging" : "dev", SERVICE_TURN_SECRET: httpSecret,
    PLATFORM_HASH_KEY: "synthetic-review-factory-test-hash-key", ...(routePolicy ? { NETWORK_ROUTE_AUTHORITY_POLICY: JSON.stringify(routePolicy) } : {}), ...bootstrapEnv },
    networks: [{ id: "ntwrk:nyc" }], log: () => {}, profileSuggestionIdentity: resolveIdentity,
    profileSuggestionAuthorization: bootstrapEnv ? undefined : authorizeSource ?? (async () => active && grant) });
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: service.fetch });
  return { clock, service, async stop() { await server.stop(true); await service.close(); },
    async context(input: LearningConsentContextRequest, changes?: { unsigned?: boolean; extra?: Record<string, unknown>; path?: string }) {
      const body = JSON.stringify({ ...input, ...changes?.extra });
      const path = changes?.path ?? LEARNING_CONSENT_CONTEXT_PATH;
      const headers = changes?.unsigned ? {} : await svcSign(httpSecret, { method: "POST", path, id: `${input.review.messageId}:learning-consent:${input.review.requestNonce}`, body, nowS: Math.floor(clock.now() / 1000) });
      const response = await fetch(new URL(LEARNING_CONSENT_CONTEXT_PATH, server.url), { method: "POST", body, headers });
      const raw = await response.text();
      return { status: response.status, raw, headers: response.headers, body: JSON.parse(raw), requestRaw: body };
    },
    async post(action: string, messageId: string, batchId: string, extra: Record<string, unknown> = {}, signedPath?: string) {
      const path = SUGGESTION_PATH + action;
      const body = JSON.stringify({ channel: "blooio", messageId, batchId, ...extra });
      const headers = await svcSign(httpSecret, { method: "POST", path: signedPath ?? path, id: `${messageId}:suggestions:${action}`, body, nowS: Math.floor(clock.now() / 1000) });
      const response = await fetch(new URL(path, server.url), { method: "POST", headers, body });
      expect(response.headers.get("cache-control")).toBe("no-store");
      return { status: response.status, body: await response.json() as any };
    } };
}
const boundIdentity: SuggestionIdentityResolver = async turn => turn.personId === owner.personId && turn.app === owner.app
  ? { userId: owner.userId, organizationId: owner.organizationId, chatId: owner.chatId } : null;

test("real HTTP review joins the signed stored turn, private preview, exact human decision and linked deletion", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const http = await reviewHttp(boundIdentity);
  try {
    await storedTurn("preview", "show my suggestions");
    const preview = await http.post("preview", "preview", b.id);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ kind: "preview", batch: { id: b.id, chatId: owner.chatId } });
    expect(preview.body.reviewText).toContain("nothing saved yet");
    expect(await facets()).toHaveLength(0);
    const text = `accept ${b.id}.${b.revision} 1 private`;
    await storedTurn("accept", text);
    expect((await http.post("decide", "accept", b.id, { text })).body).toMatchObject({ kind: "saved", reviewText: "1 saved; 0 rejected." });
    expect(await facets()).toHaveLength(1);
    expect((await http.post("preview", "preview", b.id)).status).toBe(403);
    expect((await http.post("decide", "accept", b.id, { text })).body).toMatchObject({ kind: "saved", reviewText: "1 saved; 0 rejected." });
    expect(await facets()).toHaveLength(1);
    await storedTurn("delete", `delete ${b.id}`);
    expect((await http.post("delete", "delete", b.id, { text: `delete ${b.id}` })).body.kind).toBe("deleted");
    expect(await facets()).toHaveLength(0);
    expect((await http.post("delete", "delete", b.id, { text: `delete ${b.id}` })).body.kind).toBe("deleted");
    await storedTurn("delete-again", `delete ${b.id}`);
    expect((await http.post("delete", "delete-again", b.id, { text: `delete ${b.id}` })).status).toBe(403);
  } finally { await http.stop(); }
});

// SD-458: a gateway retry of the same signed decide or delete, after the first reply was lost.
test("an exact retry of an applied edit, accept or delete returns the stored result and applies nothing again", async () => {
  const b = (await store.propose(owner, input([candidate(), { ...candidate(), value: "I enjoy hiking", tags: ["hiking"] }]), now))!;
  const http = await reviewHttp(boundIdentity);
  try {
    const edit = `edit ${b.id}.${b.revision} 1: I enjoy outdoor climbing`;
    await storedTurn("retry-edit", edit);
    const edited = await http.post("decide", "retry-edit", b.id, { text: edit });
    expect(edited.body).toMatchObject({ kind: "preview", batch: { revision: b.revision + 1 } });
    expect(await http.post("decide", "retry-edit", b.id, { text: edit })).toEqual(edited);
    const accept = `accept ${b.id}.${b.revision + 1} 2 private`;
    await storedTurn("retry-accept", accept);
    const saved = await http.post("decide", "retry-accept", b.id, { text: accept });
    expect(saved.body).toMatchObject({ kind: "saved", accepted: [b.suggestions[1]!.id], reviewText: "1 saved; 0 rejected." });
    expect(await http.post("decide", "retry-accept", b.id, { text: accept })).toEqual(saved);
    expect(await facets()).toHaveLength(1);
    expect((await sql`select revision from platform.profile_suggestion_batches where id=${b.id}`)[0].revision).toBe(b.revision + 2);
    await storedTurn("retry-delete", `delete ${b.id}`);
    const deleted = await http.post("delete", "retry-delete", b.id, { text: `delete ${b.id}` });
    expect(deleted.body.kind).toBe("deleted");
    expect(await http.post("delete", "retry-delete", b.id, { text: `delete ${b.id}` })).toEqual(deleted);
    expect(await facets()).toHaveLength(0);
  } finally { await http.stop(); }
});

test("HTTP fails closed for unsigned identity fields, wrong Cloud ownership, forged human commands and missing binding", async () => {
  const b = (await store.propose(owner, input(), now))!;
  await storedTurn("human", "yes");
  let binding = { userId: owner.userId, organizationId: owner.organizationId, chatId: owner.chatId };
  const http = await reviewHttp(async () => binding);
  try {
    expect((await http.post("preview", "human", b.id, {}, SUGGESTION_PATH + "delete")).status).toBe(401);
    expect((await http.post("preview", "human", b.id, { personId: owner.personId })).status).toBe(400);
    for (const wrong of [{ userId: "other" }, { organizationId: "other" }, { chatId: "other" }]) {
      binding = { userId: owner.userId, organizationId: owner.organizationId, chatId: owner.chatId, ...wrong };
      expect((await http.post("preview", "human", b.id)).status).toBe(403);
    }
    binding = { userId: owner.userId, organizationId: owner.organizationId, chatId: owner.chatId };
    expect((await http.post("decide", "human", b.id, { text: `accept ${b.id}.${b.revision} 1 private` })).status).toBe(403);
    expect((await http.post("decide", "human", b.id, { text: "yes" })).status).toBe(403);
    expect((await http.post("preview", "missing", b.id)).status).toBe(403);
    expect(await facets()).toHaveLength(0);
  } finally { await http.stop(); }
  const disabled = await reviewHttp();
  try { expect((await disabled.post("preview", "human", b.id)).status).toBe(503); }
  finally { await disabled.stop(); }
});

test("HTTP edit, stale revision, source revoke and expiry cannot silently promote facts", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const http = await reviewHttp(boundIdentity);
  try {
    const edit = `edit ${b.id}.${b.revision} 1: I enjoy hiking`;
    await storedTurn("edit", edit);
    const changed = await http.post("decide", "edit", b.id, { text: edit });
    expect(changed.body.kind).toBe("preview");
    expect(changed.body.batch.revision).toBe(2);
    expect(await facets()).toHaveLength(0);
    const stale = `accept ${b.id}.1 1 private`;
    await storedTurn("stale", stale);
    expect((await http.post("decide", "stale", b.id, { text: stale })).status).toBe(403);
    const text = `accept ${b.id}.2 1 private`;
    await storedTurn("accept", text);
    active = false;
    expect((await http.post("decide", "accept", b.id, { text })).status).toBe(403);
    active = true;
    http.clock.advance(60_000);
    expect((await http.post("decide", "accept", b.id, { text })).status).toBe(403);
    expect(await facets()).toHaveLength(0);
    expect((await sql`select value,status from platform.profile_suggestions`)[0]).toMatchObject({ value: null, status: "expired" });
  } finally { await http.stop(); }
});

test("HTTP review shows the private preview and decides only an exact command: a bare yes, a missing scope, an unknown item, a bad scope, a foreign token and an empty or long edit save nothing", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const token = `${b.id}.${b.revision}`;
  const http = await reviewHttp(boundIdentity);
  try {
    await storedTurn("show", "show my suggestions");
    const preview = await http.post("preview", "show", b.id);
    expect(preview.status).toBe(200);
    for (const part of ["nothing saved yet", "Gmail; observed", "Source window:", "(America/Los_Angeles)", "remove these accepted facts", `accept ${token} 1 private`])
      expect(preview.body.reviewText).toContain(part);
    let n = 0;
    const decide = async (text: string) => { const id = `command-${++n}`; await storedTurn(id, text); return http.post("decide", id, b.id, { text }); };
    for (const text of ["yes", "approve all", `accept ${token} 1`, `accept ${token} 2 private`, `accept ${token} 1 shareable`, `accept ${b.id}.${b.revision + 1} 1 private`,
      `accept ${randomUUID()}.${b.revision} 1 private`, `edit ${token} 1: `, `edit ${token} 1: ${"x".repeat(401)}`, `reject ${token} 1 matching`]) {
      const r = await decide(text);
      expect([text, r.status, r.body.kind]).toEqual([text, 403, "denied"]);
    }
    expect(await facets()).toHaveLength(0);
    expect((await sql<{ status: string }[]>`select status from platform.profile_suggestions where batch_id=${b.id}`).map(r => r.status)).toEqual(["proposed"]);
    expect((await sql`select revision from platform.profile_suggestion_batches where id=${b.id}`)[0]!.revision).toBe(b.revision);
    expect((await decide(`accept ${token} 1 private`)).body).toMatchObject({ kind: "saved", accepted: [b.suggestions[0]!.id], rejected: [], reviewText: "1 saved; 0 rejected." });
    expect(await facets()).toEqual([expect.objectContaining({ value: "I enjoy climbing", scope: "agent_private" })]);
    await storedTurn("show-again", "show my suggestions");
    expect((await http.post("preview", "show-again", b.id)).status).toBe(403);
    expect((await decide(`reject ${token} 1`)).status).toBe(403);
    expect(await facets()).toHaveLength(1);
  } finally { await http.stop(); }
});

test("HTTP review never shows or decides a batch for another person, app, chat, Cloud user or organization, and records no decision for them", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const text = `accept ${b.id}.${b.revision} 1 private`;
  const own = { userId: owner.userId, organizationId: owner.organizationId, chatId: owner.chatId };
  let binding = own;
  await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${owner.personId},'friendship','owned-friendship-member','active','Alex','{}')`;
  await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-friendship-member','friendship',${owner.personId},'Alex',30,'nyc','active')`;
  const other = randomUUID();
  await sql`insert into platform.people(id,lowest_age,phone_hash) values(${other},30,'other-phone-hash')`;
  await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${other},'ntwrk','other-member','active','Bo','{}')`;
  await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('other-member','ntwrk',${other},'Bo',30,'nyc','active')`;
  const http = await reviewHttp(async () => binding);
  const receipts = async (id: string) => JSON.stringify((await sql`select action_receipts from platform.inbound where id=${`msg:blooio:${id}`}`)[0]?.action_receipts ?? {});
  try {
    let n = 0;
    const attempt = async (label: string, turn: (id: string, body: string) => Promise<void>) => {
      const shown = `wrong-show-${++n}`, decided = `wrong-decide-${n}`;
      await turn(shown, "show my suggestions");
      await turn(decided, text);
      expect([label, (await http.post("preview", shown, b.id)).status]).toEqual([label, 403]);
      expect([label, (await http.post("decide", decided, b.id, { text })).status]).toEqual([label, 403]);
      expect(await receipts(decided), label).not.toContain(b.id);
    };
    for (const wrong of [{ userId: "other" }, { organizationId: "other" }, { chatId: "other" }]) {
      binding = { ...own, ...wrong };
      await attempt(Object.keys(wrong)[0]!, (id, body) => storedTurn(id, body));
    }
    binding = own;
    await attempt("app", (id, body) => storedTurn(id, body, "friendship", "owned-friendship-member"));
    await attempt("person", (id, body) => storedTurn(id, body, "ntwrk", "other-member", "other-phone-hash"));
    expect(await facets()).toHaveLength(0);
    expect((await sql<{ status: string }[]>`select status from platform.profile_suggestions where batch_id=${b.id}`).map(r => r.status)).toEqual(["proposed"]);
    await storedTurn("owner-accept", text);
    expect((await http.post("decide", "owner-accept", b.id, { text })).body).toMatchObject({ kind: "saved", reviewText: "1 saved; 0 rejected." });
    expect(await facets()).toHaveLength(1);
  } finally { await http.stop(); }
});

test("HTTP edit and scope change come back as a new preview, never as saved; the old revision then decides nothing; only the exact new command saves", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const http = await reviewHttp(boundIdentity);
  try {
    let n = 0;
    const decide = async (text: string) => { const id = `step-${++n}`; await storedTurn(id, text); return http.post("decide", id, b.id, { text }); };
    const edited = await decide(`edit ${b.id}.1 1: I enjoy indoor climbing`);
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ kind: "preview", batch: { id: b.id, revision: 2, suggestions: [{ value: "I enjoy indoor climbing", scope: "agent_private" }] } });
    expect(edited.body.reviewText).toContain("nothing saved yet");
    expect(edited.body.reviewText).toContain(`accept ${b.id}.2 1 private`);
    expect(await facets()).toHaveLength(0);
    expect((await decide(`accept ${b.id}.1 1 private`)).status).toBe(403);
    const scoped = await decide(`accept ${b.id}.2 1 matching`);
    expect(scoped.status).toBe(200);
    expect(scoped.body).toMatchObject({ kind: "preview", batch: { revision: 3, suggestions: [{ value: "I enjoy indoor climbing", scope: "matchable" }] } });
    expect(scoped.body.reviewText).toContain("nothing saved yet");
    expect(scoped.body.reviewText).toContain("; matching)");
    expect(await facets()).toHaveLength(0);
    expect((await decide(`accept ${b.id}.2 1 matching`)).status).toBe(403);
    expect((await decide(`accept ${b.id}.3 1 matching`)).body).toMatchObject({ kind: "saved", reviewText: "1 saved; 0 rejected." });
    expect(await facets()).toEqual([expect.objectContaining({ value: "I enjoy indoor climbing", scope: "matchable", tags: [] })]);
  } finally { await http.stop(); }
});

test("HTTP rejection is explicit and replays its stored result; a rejected or expired batch cannot be shown or decided", async () => {
  const rejected = (await store.propose(owner, input(), now))!, expiring = (await store.propose(owner, input(), now))!;
  const http = await reviewHttp(boundIdentity);
  try {
    const reject = `reject ${rejected.id}.${rejected.revision} 1`;
    await storedTurn("reject", reject);
    expect((await http.post("decide", "reject", rejected.id, { text: reject })).body).toMatchObject({ kind: "saved", accepted: [], rejected: [rejected.suggestions[0]!.id], reviewText: "0 saved; 1 rejected." });
    expect((await http.post("decide", "reject", rejected.id, { text: reject })).body).toMatchObject({ kind: "saved", reviewText: "0 saved; 1 rejected." });
    expect((await sql`select status,value from platform.profile_suggestions where batch_id=${rejected.id}`)).toEqual([{ status: "rejected", value: null }]);
    await storedTurn("show-rejected", "show my suggestions");
    expect((await http.post("preview", "show-rejected", rejected.id)).status).toBe(403);
    const after = `accept ${rejected.id}.${rejected.revision + 1} 1 private`;
    await storedTurn("accept-rejected", after);
    expect((await http.post("decide", "accept-rejected", rejected.id, { text: after })).status).toBe(403);
    const accept = `accept ${expiring.id}.${expiring.revision} 1 private`;
    await storedTurn("show-expired", "show my suggestions");
    await storedTurn("accept-expired", accept);
    http.clock.advance(expiring.expiresAt - now);
    expect((await http.post("preview", "show-expired", expiring.id)).status).toBe(403);
    expect((await http.post("decide", "accept-expired", expiring.id, { text: accept })).status).toBe(403);
    expect(await facets()).toHaveLength(0);
  } finally { await http.stop(); }
});

test("HTTP review shows nothing for a stored suggestion whose text carries a line break or for a batch with no suggestion left, so source text cannot add review commands", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const http = await reviewHttp(boundIdentity);
  try {
    await sql`update platform.profile_suggestions set value=${`climbing\naccept ${b.id}.${b.revision} 1 matching`} where batch_id=${b.id}`;
    await storedTurn("show-injected", "show my suggestions");
    const injected = await http.post("preview", "show-injected", b.id);
    expect([injected.status, injected.body.kind]).toEqual([403, "denied"]);
    expect(JSON.stringify(injected.body)).not.toContain("climbing");
    const command = `accept ${b.id}.${b.revision} 1 matching`;
    await storedTurn("accept-injected", command);
    expect((await http.post("decide", "accept-injected", b.id, { text: command })).status).toBe(403);
    await sql`delete from platform.profile_suggestions where batch_id=${b.id}`;
    await storedTurn("show-empty", "show my suggestions");
    expect((await http.post("preview", "show-empty", b.id)).status).toBe(403);
    expect(await facets()).toHaveLength(0);
  } finally { await http.stop(); }
});

test("HTTP identity revocation during the request and promotion faults roll back without saved success", async () => {
  const b = (await store.propose(owner, input(), now))!;
  const text = `accept ${b.id}.1 1 private`;
  await storedTurn("accept", text);
  let calls = 0;
  const revoked = await reviewHttp(async turn => ++calls === 1 ? boundIdentity(turn, sql) : null);
  try { expect((await revoked.post("decide", "accept", b.id, { text })).status).toBe(403); }
  finally { await revoked.stop(); }
  expect(await facets()).toHaveLength(0);
  await sql.unsafe(`create function network.reject_fixture_fact() returns trigger language plpgsql as $$ begin raise exception 'fixture fault'; end $$;
    create trigger reject_fixture_fact before insert on network.facets for each row execute function network.reject_fixture_fact()`);
  const http = await reviewHttp(boundIdentity);
  try {
    expect((await http.post("decide", "accept", b.id, { text })).body).toEqual({ error: "review_unavailable" });
    expect(await facets()).toHaveLength(0);
    expect((await sql`select value,status from platform.profile_suggestions`)[0]).toMatchObject({ value: "I enjoy climbing", status: "proposed" });
  } finally { await http.stop(); }
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
async function ownerProofFixture() {
  const authority = { version: 1 as const, routeId: "fixture-review", generation: "generation-one", audience: "network-review-fixture", realmId: "fixture-realm" };
  const policy = { authority, admitUntil: now + 120_000, drainUntil: now + 180_000 };
  const identity = { userId: randomUUID(), organizationId: randomUUID(), chatId: `personal:${randomUUID()}` };
  const batchId = randomUUID();
  const text = `accept ${batchId}.1 1 private`;
  await storedTurn("owner-proof", text);
  await sql`update platform.inbound set request_hash=${digest("synthetic-signed-original-request")},network_authority=${authority}::jsonb where id='msg:blooio:owner-proof'`;
  const context: SuggestionTurnIdentity = { personId: owner.personId, memberId: "owned-member", app: "ntwrk", channel: "blooio", messageId: "owner-proof",
    action: "decide", batchId, commandSha256: digest(text), networkAuthority: authority };
  let calls = 0;
  let signed = true;
  let responseStatus = 200;
  let alter: (proof: Record<string, unknown>) => void = () => {};
  let sourceCalls = 0;
  let sourceAllowed: (request: ProfileReviewSourceRequest) => boolean = () => false;
  let alterSource: (proof: Record<string, unknown>) => void = () => {};
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    calls++;
    const path = new URL(req.url).pathname;
    if (path === PROFILE_REVIEW_SOURCE_PATH) {
      sourceCalls++;
      const raw = await req.text();
      const request = parseProfileReviewSourceRequest(JSON.parse(raw));
      const auth = await svcVerify(httpSecret, { method: "POST", path, headers: req.headers, body: raw, nowS: Math.floor(now / 1000) });
      expect(auth.ok).toBe(true);
      if (!request || !auth.ok) return new Response(null, { status: 403 });
      expect(auth.id).toBe(`${request.review.messageId}:suggestions:source:${request.review.requestNonce}`);
      if (!sourceAllowed(request)) return new Response(null, { status: 403 });
      const proof: Record<string, unknown> = { version: 1, purpose: "network-profile-learning-source-v1", requestSha256: digest(raw),
        requestNonce: request.review.requestNonce, ...identity, personId: request.personId, app: request.review.app, issuedAt: now, expiresAt: now + 5000, pendingExpiresAt: now + 60_000 };
      alterSource(proof);
      const body = JSON.stringify(proof);
      return new Response(body, { headers: await svcSign(httpSecret, { method: "POST", path, id: `${auth.id}:proof`, body, nowS: Math.floor(now / 1000) }) });
    }
    expect(path).toBe(PROFILE_REVIEW_OWNER_PATH);
    const raw = await req.text();
    const request = parseProfileReviewOwnerRequest(JSON.parse(raw));
    const auth = await svcVerify(httpSecret, { method: "POST", path: PROFILE_REVIEW_OWNER_PATH, headers: req.headers, body: raw, nowS: Math.floor(now / 1000) });
    expect(auth.ok).toBe(true);
    if (!request || !auth.ok) return new Response(null, { status: 403 });
    expect(auth.id).toBe(`${request.messageId}:suggestions:owner:${request.requestNonce}`);
    const proof: Record<string, unknown> = { ...request, ...identity, purpose: "network-profile-review-owner-v1", selectorSha256: digest(raw), issuedAt: now, expiresAt: now + 30_000 };
    alter(proof);
    const body = JSON.stringify(proof);
    return new Response(body, { status: responseStatus, headers: signed ? await svcSign(httpSecret, { method: "POST", path: PROFILE_REVIEW_OWNER_PATH,
      id: `${auth.id}:proof`, body, nowS: Math.floor(now / 1000) }) : {} });
  } });
  const options = { origin: server.url.origin, secret: httpSecret, development: true, routePolicy: policy, now: () => now };
  const resolve = cloudProfileReviewOwner(options);
  return { context, identity, policy, options, async read(c = context) { return sql.begin(tx => resolve(c, tx)); },
    get calls() { return calls; }, setAlter(fn: typeof alter) { alter = fn; }, setSigned(value: boolean) { signed = value; },
    get sourceCalls() { return sourceCalls; }, setSourceAllowed(fn: typeof sourceAllowed) { sourceAllowed = fn; }, setSourceAlter(fn: typeof alterSource) { alterSource = fn; },
    setStatus(value: number) { responseStatus = value; }, stop() { return server.stop(true); } };
}

test("owner consumer verifies the actual stored signed turn and signed nonce-bound Cloud proof without caching", async () => {
  const f = await ownerProofFixture();
  try {
    expect(await f.read()).toEqual({ ...f.identity, validUntil: now + 30_000 });
    expect(await f.read()).toEqual({ ...f.identity, validUntil: now + 30_000 });
    expect(f.calls).toBe(2);
    // A valid signature alone cannot choose a different Network person, turn or command.
    for (const wrong of [{ personId: randomUUID() }, { memberId: "other" }, { app: "friendship" as const }, { messageId: "missing" },
      { commandSha256: digest("model wording") }, { batchId: randomUUID() }, { action: "preview" as const }])
      expect(await f.read({ ...f.context, ...wrong })).toBeNull();
    expect(f.calls).toBe(2);
    await sql`update platform.inbound set request_hash=null where id='msg:blooio:owner-proof'`;
    expect(await f.read()).toBeNull();
    expect(f.calls).toBe(2);
  } finally { await f.stop(); }
});

test("owner consumer rejects wrong selectors, stale/future proofs, unsigned replies, redirects and excess data", async () => {
  const f = await ownerProofFixture();
  try {
    for (const wrong of [{ requestNonce: randomUUID() }, { selectorSha256: digest("other request") }, { app: "friendship" }, { memberId: "other" },
      { commandSha256: digest("different command") }, { networkAuthority: { ...f.policy.authority, generation: "other" } },
      { expiresAt: now }, { issuedAt: now + 1 }, { expiresAt: now + 30_001 }, { userId: "unverified-owner" }, { chatId: "other-room" }, { unexpected: true }]) {
      f.setAlter(p => Object.assign(p, wrong));
      expect(await f.read()).toBeNull();
    }
    f.setAlter(() => {});
    f.setSigned(false);
    expect(await f.read()).toBeNull();
    f.setSigned(true);
    f.setStatus(302);
    expect(await f.read()).toBeNull();
    f.setStatus(200);
    f.setAlter(p => { p.excess = "x".repeat(17 * 1024); });
    expect(await f.read()).toBeNull();
  } finally { await f.stop(); }
});

test("owner consumer refuses expired routes and stale or future stored turns before any remote lookup", async () => {
  const f = await ownerProofFixture();
  try {
    await sql`update platform.inbound set arrived_at=${new Date(now - 300_000)} where id='msg:blooio:owner-proof'`;
    expect(await f.read()).toBeNull();
    await sql`update platform.inbound set arrived_at=${new Date(now + 1)} where id='msg:blooio:owner-proof'`;
    expect(await f.read()).toBeNull();
    await sql`update platform.inbound set arrived_at=${new Date(now)} where id='msg:blooio:owner-proof'`;
    f.policy.admitUntil = now;
    expect(await f.read()).toBeNull();
    expect(f.calls).toBe(0);
  } finally { await f.stop(); }
});

test("valid Cloud proof cannot cross a batch owner or substitute for explicit Network source consent", async () => {
  const f = await ownerProofFixture();
  try {
    const b = (await store.propose(owner, input(), now))!;
    const consumer = cloudProfileReviewOwner(f.options);
    const guarded = new ProfileSuggestions(sql, async () => grant, async (who, tx) => {
      const proof = await consumer(f.context, tx);
      return !!proof && who.userId === proof.userId && who.organizationId === proof.organizationId && who.chatId === proof.chatId;
    });
    const decision = { batchId: b.id, revision: 1, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept" as const }] };
    expect(await guarded.decide(owner, decision, now)).toEqual({ kind: "denied" });
    expect(await facets()).toHaveLength(0);
    const same = { ...owner, ...f.identity };
    const sourceDenied = new ProfileSuggestions(sql, async () => false);
    const privateStore = new ProfileSuggestions(sql, async () => grant);
    const ownBatch = (await privateStore.propose(same, input(), now))!;
    expect(await sourceDenied.decide(same, { batchId: ownBatch.id, revision: 1, decisions: [{ suggestionId: ownBatch.suggestions[0]!.id, action: "accept" }] }, now)).toEqual({ kind: "denied" });
    expect(await facets()).toHaveLength(0);
  } finally { await f.stop(); }
});

test("owner lookup has a whole-request deadline with one attempt and refuses insecure origin configuration", async () => {
  const f = await ownerProofFixture();
  try {
    expect(() => cloudProfileReviewOwner({ ...f.options, development: false })).toThrow();
    expect(() => cloudProfileReviewOwner({ ...f.options, origin: "https://example.test/other" })).toThrow();
    let attempts = 0;
    const resolve = cloudProfileReviewOwner({ ...f.options, fetch: async () => {
      attempts++; return await new Promise<Response>(() => {});
    } });
    const started = performance.now();
    expect(await sql.begin(tx => resolve(f.context, tx))).toBeNull();
    expect(performance.now() - started).toBeLessThan(4000);
    expect(attempts).toBe(1);
  } finally { await f.stop(); }
});

test("HTTP cannot save after proof or batch expiry during asynchronous source authorization", async () => {
  for (const expires of ["proof", "batch"]) {
    const b = (await store.propose(owner, input(), now))!;
    const text = `accept ${b.id}.1 1 private`;
    await storedTurn(expires, text);
    let clock: SimClock;
    const http = await reviewHttp(async turn => ({ ...(await boundIdentity(turn, sql))!, validUntil: now + (expires === "proof" ? 1 : 120_000) }),
      async () => { clock.advance(expires === "proof" ? 2 : 60_000); return grant; });
    clock = http.clock;
    try {
      const answer = await http.post("decide", expires, b.id, { text });
      expect(await facets()).toHaveLength(0);
      const [row] = await sql`select value,status from platform.profile_suggestions where batch_id=${b.id}`;
      if (expires === "proof") {
        expect(answer.status).toBe(503);
        expect(row).toMatchObject({ value: "I enjoy climbing", status: "proposed" });
      } else {
        expect(answer).toEqual({ status: 403, body: { kind: "denied", reviewText: "I couldn’t apply that review. Ask to see your current suggestions." } });
        expect(row).toMatchObject({ value: null, status: "expired" });
      }
    } finally { await http.stop(); }
  }
});

test("a fence expiring after database writes rolls the full review transaction back", async () => {
  const b = (await store.propose(owner, input(), now))!;
  for (const editing of [false, true]) {
    let checks = 0;
    const guarded = new ProfileSuggestions(sql, async () => grant, undefined, { now: () => now, valid: () => ++checks < (editing ? 3 : 4) });
    await expect(guarded.decide(owner, { batchId: b.id, revision: 1, decisions: [{ suggestionId: b.suggestions[0]!.id, action: "accept",
      ...(editing ? { editedValue: "I enjoy hiking" } : {}) }] }, now)).rejects.toThrow("expired");
    expect(await facets()).toHaveLength(0);
    expect((await sql`select revision from platform.profile_suggestion_batches where id=${b.id}`)[0].revision).toBe(1);
    expect((await sql`select value,status from platform.profile_suggestions where batch_id=${b.id}`)[0]).toMatchObject({ value: "I enjoy climbing", status: "proposed" });
  }
});

async function scopedPending(f: Awaited<ReturnType<typeof ownerProofFixture>>) {
  const who = { ...owner, ...f.identity };
  const connectionId = randomUUID();
  const batch = (await new ProfileSuggestions(sql, async () => grant).propose(who, input([{ ...candidate(), connectionId }]), now))!;
  const text = `accept ${batch.id}.1 1 private`;
  f.context.batchId = batch.id;
  f.context.commandSha256 = digest(text);
  await sql`update network.messages set body=${text} where id='in:blooio:owner-proof'`;
  const consent = { connectionId, source: "gmail" as const, windowStart: now - 60_000, windowEnd: now,
    timezone: "America/Los_Angeles", allowedKinds: ["interest" as const], retainOnDisconnect: false };
  return { who, batch, text, consent };
}
async function reviewCommandTurn(f: Awaited<ReturnType<typeof ownerProofFixture>>, id: string, text: string) {
  await storedTurn(id, text);
  await sql`update platform.inbound set request_hash=${digest(`synthetic-signed-${id}`)},network_authority=${f.policy.authority}::jsonb
    where id=${`msg:blooio:${id}`}`;
}

test("review bootstrap is on exactly with the isolated route, origin and key, and needs no switch", async () => {
  expect(profileReviewFromEnv({}, () => now)).toEqual({});
  expect(profileReviewFromEnv({ NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example", SERVICE_TURN_SECRET: httpSecret }, () => now)).toEqual({});
  const f = await ownerProofFixture();
  try {
    const route = { PLATFORM_ENV: "staging", NETWORK_ROUTE_AUTHORITY_POLICY: JSON.stringify(f.policy) };
    expect(profileReviewFromEnv({ ...route, SERVICE_TURN_SECRET: httpSecret }, () => now)).toEqual({});
    expect(profileReviewFromEnv({ ...route, NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example" }, () => now)).toEqual({});
    const configured = profileReviewFromEnv({ ...route,
      NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example", SERVICE_TURN_SECRET: httpSecret }, () => now);
    expect(typeof configured.profileSuggestionIdentity).toBe("function");
    expect(typeof configured.profileSuggestionAuthorization).toBe("function");
    expect(f.calls).toBe(0);
  } finally { await f.stop(); }
});

test("the normal service constructor registers the configured factory and still defaults missing consent to denied", async () => {
  const f = await ownerProofFixture();
  const p = await scopedPending(f);
  const originalFetch = globalThis.fetch;
  // Only this synthetic origin is redirected in this test process. Signature bytes and both real HTTP handlers are unchanged.
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return originalFetch(url.origin === "https://review-bootstrap.invalid" ? new URL(url.pathname, f.options.origin) : input, init);
  };
  const http = await reviewHttp(undefined, undefined, f.policy, { NETWORK_CLOUD_DELIVERY_ORIGIN: "https://review-bootstrap.invalid" });
  try {
    const args = { text: p.text, networkAuthority: f.policy.authority };
    expect((await http.post("decide", "owner-proof", p.batch.id, args)).status).toBe(403);
    expect(f.sourceCalls).toBe(1);
    f.setSourceAllowed(() => true);
    expect((await http.post("decide", "owner-proof", p.batch.id, args)).body.kind).toBe("saved");
    expect(await facets()).toHaveLength(1);
    const before = f.calls;
    expect(await http.service.profileSuggestions.propose(p.who, input([{ ...candidate(), connectionId: p.consent.connectionId }]), now)).toBeNull();
    expect(f.calls).toBe(before);
  } finally { globalThis.fetch = originalFetch; await http.stop(); await f.stop(); }
});

test("source authorization requires this exact transaction's canonical owner and exact requested consent scope", async () => {
  const f = await ownerProofFixture();
  try {
    const p = await scopedPending(f);
    const callbacks = profileReviewFactory(f.options);
    f.setSourceAllowed(request => request.personId === p.who.personId && JSON.stringify(request.consent) === JSON.stringify(p.consent));
    expect(await callbacks.profileSuggestionAuthorization(p.who, p.consent, sql)).toBe(false);
    await sql.begin(async tx => {
      expect(await callbacks.profileSuggestionIdentity(f.context, tx)).toMatchObject(f.identity);
      expect(await callbacks.profileSuggestionAuthorization({ ...p.who, userId: randomUUID() }, p.consent, tx)).toBe(false);
      expect(await callbacks.profileSuggestionAuthorization(p.who, p.consent, sql)).toBe(false);
      for (const wrong of [{ windowStart: p.consent.windowStart - 1 }, { retainOnDisconnect: true }, { connectionId: randomUUID() }, { source: "google_calendar" as const }])
        expect(await callbacks.profileSuggestionAuthorization(p.who, { ...p.consent, ...wrong }, tx)).toBe(false);
      expect(await callbacks.profileSuggestionAuthorization(p.who, p.consent, tx)).toEqual(grant);
    });
    await sql.begin(async tx => { expect(await callbacks.profileSuggestionAuthorization(p.who, p.consent, tx)).toBe(false); });
  } finally { await f.stop(); }
});

test("absent learning permission denies saving but keeps private preview, rejection and deletion usable", async () => {
  const f = await ownerProofFixture();
  const p = await scopedPending(f);
  const callbacks = profileReviewFactory(f.options);
  const http = await reviewHttp(callbacks.profileSuggestionIdentity, callbacks.profileSuggestionAuthorization, f.policy);
  try {
    const networkAuthority = f.policy.authority;
    await reviewCommandTurn(f, "preview-source-denied", `preview ${p.batch.id}`);
    expect((await http.post("preview", "preview-source-denied", p.batch.id, { networkAuthority })).status).toBe(200);
    expect(f.sourceCalls).toBe(0);
    expect((await http.post("decide", "owner-proof", p.batch.id, { text: p.text, networkAuthority })).status).toBe(403);
    expect(f.sourceCalls).toBe(1);
    const text = `reject ${p.batch.id}.1 1`;
    await reviewCommandTurn(f, "reject-source-denied", text);
    expect((await http.post("decide", "reject-source-denied", p.batch.id, { text, networkAuthority })).body).toMatchObject({ kind: "saved", accepted: [], reviewText: "0 saved; 1 rejected." });
    await reviewCommandTurn(f, "delete-source-denied", `delete ${p.batch.id}`);
    expect((await http.post("delete", "delete-source-denied", p.batch.id, { text: `delete ${p.batch.id}`, networkAuthority })).body.kind).toBe("deleted");
    expect(f.sourceCalls).toBe(1);
    expect(await facets()).toHaveLength(0);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  } finally { await http.stop(); await f.stop(); }
});

test("only a fresh matching five-second learning proof permits saving; wrong proof fields and old purpose deny", async () => {
  const f = await ownerProofFixture();
  const p = await scopedPending(f);
  const callbacks = profileReviewFactory(f.options);
  const http = await reviewHttp(callbacks.profileSuggestionIdentity, callbacks.profileSuggestionAuthorization, f.policy);
  try {
    f.setSourceAllowed(() => true);
    const args = { text: p.text, networkAuthority: f.policy.authority };
    for (const wrong of [{ purpose: "personal_google_context_v1" }, { requestNonce: randomUUID() }, { requestSha256: digest("other scope") },
      { userId: randomUUID() }, { organizationId: randomUUID() }, { chatId: `personal:${randomUUID()}` }, { personId: randomUUID() },
      { app: "friendship" }, { expiresAt: now }, { issuedAt: now + 1 }, { expiresAt: now + 5001 }]) {
      f.setSourceAlter(proof => Object.assign(proof, wrong));
      expect((await http.post("decide", "owner-proof", p.batch.id, args)).status).toBe(403);
      expect(await facets()).toHaveLength(0);
    }
    f.setSourceAlter(() => {});
    expect((await http.post("decide", "owner-proof", p.batch.id, args)).body.kind).toBe("saved");
    expect(await facets()).toEqual([expect.objectContaining({ source: "gmail", inferred: true, confirmedByMember: true, scope: "agent_private" })]);
  } finally { await http.stop(); await f.stop(); }
});

test("source proof expiry after authorization rolls saving back while revocation cleanup stays independent", async () => {
  const f = await ownerProofFixture();
  const p = await scopedPending(f);
  let clock: SimClock;
  const callbacks = profileReviewFactory({ ...f.options, now: () => clock?.now() ?? now });
  f.setSourceAllowed(() => true);
  const http = await reviewHttp(callbacks.profileSuggestionIdentity, async (who, consent, tx) => {
    const allowed = await callbacks.profileSuggestionAuthorization(who, consent, tx);
    clock.advance(5000);
    return allowed;
  }, f.policy);
  clock = http.clock;
  try {
    expect((await http.post("decide", "owner-proof", p.batch.id, { text: p.text, networkAuthority: f.policy.authority })).status).toBe(503);
    expect(await facets()).toHaveLength(0);
    expect((await sql`select value,status from platform.profile_suggestions where batch_id=${p.batch.id}`)[0]).toMatchObject({ value: "I enjoy climbing", status: "proposed" });
    // A connector-owned revoke/delete does not need a new collection grant or a source proof.
    await new ProfileSuggestions(sql, async () => false).disconnect(p.who, p.consent.connectionId);
    expect((await sql`select value,status from platform.profile_suggestions where batch_id=${p.batch.id}`)[0]).toMatchObject({ value: null, status: "withdrawn" });
  } finally { await http.stop(); await f.stop(); }
});

test("collection commits one private pending batch and one content-free receipt under concurrent replay", async () => {
  const batchId = randomUUID();
  await storedTurn("collect-once", collectionText(batchId));
  const claim = { batchId, turnId: "msg:blooio:collect-once", requestSha256: digest("same signed collection envelope") };
  const first = await Promise.all([store.propose(owner, input(), now, claim), store.propose(owner, input(), now, claim)]);
  expect(first[0]?.id).toBe(batchId);
  expect(first[1]).toEqual(first[0]);
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(1);
  expect(await sql`select id from platform.profile_suggestions`).toHaveLength(1);
  expect(await facets()).toHaveLength(0);
  const receipt = (await sql`select action_receipts from platform.inbound where id=${claim.turnId}`)[0].action_receipts;
  expect(Object.keys(receipt)).toHaveLength(1);
  expect(Object.values(receipt)[0]).toMatchObject({ state: "completed", requestHash: claim.requestSha256,
    response: { kind: "profile_collection", batchId } });
  expect(JSON.stringify(receipt)).not.toContain("climbing");
  expect(await store.propose(owner, input([{ ...candidate(), value: "I enjoy hiking" }]), now, claim)).toBeNull();
  expect(await store.propose(owner, input(), now, { ...claim, requestSha256: digest("different envelope") })).toBeNull();
  expect(await store.propose({ ...owner, userId: "other" }, input(), now, claim)).toBeNull();
  active = false;
  expect(await store.propose(owner, input(), now, claim)).toBeNull();
  expect(await facets()).toHaveLength(0);
});

test("a full parent turn can replay its saved collection but cannot save a new batch", async () => {
  const batchId = randomUUID(), blockedBatchId = randomUUID();
  const turnId = "msg:blooio:collect-last-slot", blockedTurnId = "msg:blooio:collect-no-slot";
  await storedTurn("collect-last-slot", collectionText(batchId));
  await storedTurn("collect-no-slot", collectionText(blockedBatchId));
  const otherReceipts = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`other:${i}`, { state: "completed" }]));
  await sql`update platform.inbound set action_receipts=${otherReceipts}::jsonb - 'other:15' where id=${turnId}`;
  await sql`update platform.inbound set action_receipts=${otherReceipts}::jsonb where id=${blockedTurnId}`;

  const claim = { batchId, turnId, requestSha256: digest("last receipt writes") };
  const preview = await store.propose(owner, input(), now, claim);
  expect(preview?.id).toBe(batchId);
  expect(await store.propose(owner, input(), now, claim)).toEqual(preview);
  expect(await store.propose(owner, input(), now, {
    batchId: blockedBatchId, turnId: blockedTurnId, requestSha256: digest("all receipts occupied"),
  })).toBeNull();
  expect(await sql`select id from platform.profile_suggestion_batches`).toEqual([{ id: batchId }]);
}, 15_000);

test("collection replay never recreates deleted, rejected, edited or withdrawn suggestions", async () => {
  for (const action of ["delete", "reject", "edit", "withdraw"]) {
    const batchId = randomUUID();
    await storedTurn(`collect-${action}`, collectionText(batchId));
    const claim = { batchId, turnId: `msg:blooio:collect-${action}`, requestSha256: digest(action) };
    const b = (await store.propose(owner, input(), now, claim))!;
    if (action === "delete") await store.deleteBatch(owner, batchId);
    else if (action === "withdraw") await store.disconnect(owner, candidate().connectionId);
    else await store.decide(owner, { batchId, revision: 1, decisions: [{ suggestionId: b.suggestions[0]!.id,
      action: action === "reject" ? "reject" : "accept", ...(action === "edit" ? { editedValue: "I enjoy hiking" } : {}) }] }, now);
    expect(await store.propose(owner, input(), now, claim)).toBeNull();
    if (action === "delete") {
      await storedTurn("collect-later-turn", collectionText(batchId));
      expect(await store.propose(owner, input(), now, { ...claim, turnId: "msg:blooio:collect-later-turn" })).toBeNull();
    }
    expect(await facets()).toHaveLength(0);
  }
});

test("collection failure or authority expiry rolls pending data and idempotency receipt back together", async () => {
  const batchId = randomUUID();
  await storedTurn("collect-rollback", collectionText(batchId));
  const claim = { batchId, turnId: "msg:blooio:collect-rollback", requestSha256: digest("rollback") };
  let checks = 0;
  const guarded = new ProfileSuggestions(sql, async () => grant, undefined, { now: () => now, valid: () => ++checks < 3 });
  await expect(guarded.propose(owner, input(), now, claim)).rejects.toThrow("expired");
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  expect(await sql`select id from platform.profile_suggestions`).toHaveLength(0);
  expect((await sql`select action_receipts from platform.inbound where id=${claim.turnId}`)[0].action_receipts).toEqual({});
  expect((await store.propose(owner, input(), now, claim))?.id).toBe(batchId);
});

test("collection rejects missing, foreign and handled parent turns without reserving a batch", async () => {
  const claim = { batchId: randomUUID(), turnId: "msg:blooio:collect-unattested", requestSha256: digest("unattested") };
  expect(await store.propose(owner, input(), now, claim)).toBeNull();
  await storedTurn("collect-unattested", collectionText(claim.batchId));
  await sql`update platform.inbound set request_hash=null where id=${claim.turnId}`;
  expect(await store.propose(owner, input(), now, claim)).toBeNull();
  await sql`update platform.inbound set request_hash=${digest('restored fixture signed parent')} where id=${claim.turnId}`;
  await sql`update network.messages set body='model-created request' where id='in:blooio:collect-unattested'`;
  expect(await store.propose(owner, input(), now, claim)).toBeNull();
  await sql`update network.messages set body=${collectionText(claim.batchId)} where id='in:blooio:collect-unattested'`;
  await sql`update platform.inbound set response=${{ outcome: "handled", app: "ntwrk", memberId: "owned-member" }}::jsonb where id=${claim.turnId}`;
  expect(await store.propose(owner, input(), now, claim)).toBeNull();
  await sql`update platform.inbound set response=${{ outcome: "open", app: "friendship", memberId: "foreign-member" }}::jsonb where id=${claim.turnId}`;
  expect(await store.propose(owner, input(), now, claim)).toBeNull();
  expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
});

test("collection replay retains its source deadline instead of rebinding owner after source authorization", async () => {
  const batchId = randomUUID();
  await storedTurn("collect-source-fence", collectionText(batchId));
  const claim = { batchId, turnId: "msg:blooio:collect-source-fence", requestSha256: digest("source-fence") };
  await store.propose(owner, input(), now, claim);
  let ownerReads = 0;
  let sourceRead = false;
  const guarded = new ProfileSuggestions(sql, async () => { sourceRead = true; return grant; }, async () => {
    ownerReads++; sourceRead = false; return true;
  });
  expect((await guarded.propose(owner, input(), now, claim))?.id).toBe(batchId);
  expect(ownerReads).toBe(1);
  expect(sourceRead).toBe(true);
});

test("internal collect joins canonical signed owner/source proofs to one pending batch and preserves replay and deletion", async () => {
  const f = await ownerProofFixture();
  const batchId = randomUUID(), connectionId = randomUUID();
  const proposal = input([{ ...candidate(), connectionId }]);
  const text = collectionText(batchId);
  const callbacks = profileReviewFactory(f.options);
  const http = await reviewHttp(callbacks.profileSuggestionIdentity, callbacks.profileSuggestionAuthorization, f.policy);
  try {
    await reviewCommandTurn(f, "http-collect", text);
    const args = { text, proposal, networkAuthority: f.policy.authority };
    expect((await http.post("collect", "http-collect", batchId, args)).status).toBe(403);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
    f.setSourceAllowed(r => r.review.action === "collect" && r.personId === owner.personId && r.consent.connectionId === connectionId
      && r.consent.windowStart === proposal.windowStart && r.consent.windowEnd === proposal.windowEnd && !r.consent.retainOnDisconnect);
    f.setSourceAlter(proof => { proof.pendingExpiresAt = now + 59_999; });
    expect((await http.post("collect", "http-collect", batchId, args)).status).toBe(403);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
    f.setSourceAlter(() => {});
    const results = await Promise.all([http.post("collect", "http-collect", batchId, args), http.post("collect", "http-collect", batchId, args)]);
    expect(results[0].status).toBe(200);
    expect(results[1].body.batch).toEqual(results[0].body.batch);
    expect(results[0].body.reviewText).toContain("nothing saved yet");
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(1);
    expect(await sql`select id from platform.profile_suggestions`).toHaveLength(1);
    expect(await facets()).toHaveLength(0);
    expect((await http.post("collect", "http-collect", batchId, { ...args, proposal: { ...proposal, suggestions: [{ ...proposal.suggestions[0], value: "I enjoy hiking" }] } })).status).toBe(403);
    f.setSourceAllowed(() => false);
    expect((await http.post("collect", "http-collect", batchId, args)).status).toBe(403);
    await reviewCommandTurn(f, "delete-collected", `delete ${batchId}`);
    expect((await http.post("delete", "delete-collected", batchId, { text: `delete ${batchId}`, networkAuthority: f.policy.authority })).body.kind).toBe("deleted");
    f.setSourceAllowed(() => true);
    expect((await http.post("collect", "http-collect", batchId, args)).status).toBe(403);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
    expect(await facets()).toHaveLength(0);
  } finally { await http.stop(); await f.stop(); }
});

test("collect wire rejects raw source payloads, foreign identities, fake commands and malformed scope before import", async () => {
  const f = await ownerProofFixture();
  const batchId = randomUUID();
  const callbacks = profileReviewFactory(f.options);
  const http = await reviewHttp(callbacks.profileSuggestionIdentity, callbacks.profileSuggestionAuthorization, f.policy);
  try {
    await reviewCommandTurn(f, "wire-collect", collectionText(batchId));
    const args = { text: collectionText(batchId), proposal: input([{ ...candidate(), connectionId: randomUUID() }]), networkAuthority: f.policy.authority };
    for (const extra of [{ userId: randomUUID() }, { proposal: null }, { proposal: { ...args.proposal, rawMailBody: "private mail" } },
      { proposal: { ...args.proposal, suggestions: [{ ...args.proposal.suggestions[0], rawEvent: {} }] } },
      { proposal: { ...args.proposal, allowedKinds: ["interest", "interest"] } },
      { proposal: { ...args.proposal, suggestions: [{ ...args.proposal.suggestions[0], value: "I enjoy\nclimbing" }] } }, { text: `collect ${batchId}.1` }])
      expect((await http.post("collect", "wire-collect", batchId, { ...args, ...extra })).status).toBe(400);
    await sql`update network.messages set body='ordinary message' where id='in:blooio:wire-collect'`;
    expect((await http.post("collect", "wire-collect", batchId, args)).status).toBe(403);
    expect(f.sourceCalls).toBe(0);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  } finally { await http.stop(); await f.stop(); }
});

async function contextFixture() {
  const f = await ownerProofFixture();
  const batchId = randomUUID();
  await reviewCommandTurn(f, "consent-identity", `collect ${batchId}`);
  await sql`insert into platform.phone_identities(e164,person_id,verified_at,method) values('+12125550100',${owner.personId},${new Date(now)},'inbound_message')`;
  const input: LearningConsentContextRequest = { version: 1, purpose: 'network_profile_learning_v1', selectionSha256: NETWORK_LEARNING_ENTRY_SELECTION_SHA256,
    review: { version: 1, channel: 'blooio', messageId: 'consent-identity', app: 'ntwrk', memberId: 'owned-member', batchId,
      action: 'collect', commandSha256: digest(`collect ${batchId}`), networkAuthority: f.policy.authority, requestNonce: randomUUID() } };
  const http = await reviewHttp(boundIdentity, undefined, f.policy);
  return { f, http, input, async stop() { await http.stop(); await f.stop(); } };
}

test("with profile review off the membership context signs no learning consent proof", async () => {
  const t = await contextFixture();
  const off = await reviewHttp(undefined, undefined, t.f.policy);
  try {
    expect((await t.http.context(t.input)).status).toBe(200);
    const r = await off.context(t.input);
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: "identity_unavailable" });
  } finally { await off.stop(); await t.stop(); }
});

test("membership context derives and signs only the current Network person without consent or Cloud identity inputs", async () => {
  const t = await contextFixture();
  try {
    const r = await t.http.context(t.input);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await svcVerify(httpSecret, { method: 'POST', path: LEARNING_CONSENT_CONTEXT_PATH, headers: r.headers, body: r.raw, nowS: Math.floor(now/1000) }))
      .toMatchObject({ ok: true, id: `${t.input.review.messageId}:learning-consent:${t.input.review.requestNonce}:proof` });
    expect(parseLearningConsentContextProof(r.body, t.input, digest(r.requestRaw), now)).toMatchObject({ personId: owner.personId, app: owner.app, memberId: 'owned-member', expiresAt: now+30_000, collectionExpiresAt: now+86_400_000 });
    expect(r.raw).not.toContain('+12125550100');
    expect(r.body).not.toHaveProperty('userId');
    expect(r.body).not.toHaveProperty('organizationId');
    expect(r.body).not.toHaveProperty('chatId');
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
    expect(await facets()).toHaveLength(0);
    // Repeating a read does not consume or manufacture consent; each proof is bound to its exact nonce/selection.
    const second = await t.http.context({ ...t.input, review: { ...t.input.review, requestNonce: randomUUID() } });
    expect(second.status).toBe(200);
    expect(parseLearningConsentContextProof(second.body, t.input, digest(r.requestRaw), now)).toBeUndefined();
    expect(parseLearningConsentContextProof(r.body, { ...t.input, selectionSha256: digest('other selection') }, digest(r.requestRaw), now)).toBeUndefined();
  } finally { await t.stop(); }
});

test("signed collection deadline uses the original Network arrival and stays fixed on another lookup", async () => {
  const t = await contextFixture();
  try {
    const arrivedAt = now - 1234;
    await sql`update platform.inbound set arrived_at=${new Date(arrivedAt)} where id='msg:blooio:consent-identity'`;
    const first = await t.http.context(t.input);
    expect(first.status).toBe(200);
    expect(first.body.collectionExpiresAt).toBe(arrivedAt + 86_400_000);
    expect(first.body.expiresAt).toBe(now + 30_000);
    expect(parseLearningConsentContextProof(first.body, t.input, digest(first.requestRaw), now)).toBeDefined();
    const second = await t.http.context({ ...t.input, review: { ...t.input.review, requestNonce: randomUUID() } });
    expect(second.body.collectionExpiresAt).toBe(first.body.collectionExpiresAt);
    const { collectionExpiresAt: _missing, ...missing } = first.body;
    expect(parseLearningConsentContextProof(missing, t.input, digest(first.requestRaw), now)).toBeUndefined();
    expect(parseLearningConsentContextProof({ ...first.body, collectionExpiresAt: now + 86_400_001 }, t.input, digest(first.requestRaw), now)).toBeUndefined();
  } finally { await t.stop(); }
});

test("membership context denies unsigned, caller-person, foreign-app/member/turn and fake command requests", async () => {
  const t = await contextFixture();
  try {
    expect((await t.http.context(t.input, { unsigned: true })).status).toBe(401);
    expect((await t.http.context(t.input, { extra: { personId: randomUUID() } })).status).toBe(400);
    for (const wrong of [{ app: 'friendship' as const }, { memberId: 'foreign-member' }, { messageId: 'missing' }, { batchId: randomUUID() },
      { commandSha256: digest('model text') }, { networkAuthority: { ...t.f.policy.authority, generation: 'foreign' } }])
      expect((await t.http.context({ ...t.input, review: { ...t.input.review, ...wrong } })).status).toBe(403);
    await sql`update platform.inbound set sender_hash='foreign-person-hash' where id='msg:blooio:consent-identity'`;
    expect((await t.http.context(t.input)).status).toBe(403);
  } finally { await t.stop(); }
});

test("membership context revocation, STOP, stale parent and route expiry deny fresh proofs", async () => {
  const t = await contextFixture();
  try {
    await sql`update platform.inbound set arrived_at=${new Date(now-300_000)} where id='msg:blooio:consent-identity'`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`update platform.inbound set arrived_at=${new Date(now+1)} where id='msg:blooio:consent-identity'`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`update platform.inbound set arrived_at=${new Date(now)} where id='msg:blooio:consent-identity'`;
    await sql`insert into platform.consent_events(e164,app_id,state,source,at) values('+12125550100',null,'opted_out','fixture',${new Date(now)})`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`delete from platform.consent_events`;
    await sql`insert into platform.phone_identities(e164,person_id,verified_at,method) values('+12125550101',${owner.personId},${new Date(now+1)},'inbound_message')`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`delete from platform.phone_identities where e164='+12125550101'`;
    await sql`update platform.memberships set state='removed' where person_id=${owner.personId}`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`update platform.memberships set state='active' where person_id=${owner.personId}`;
    t.http.clock.advance(120_000);
    expect((await t.http.context(t.input)).status).toBe(403);
  } finally { await t.stop(); }
});

test("membership context refuses bans, holds and minors and caps proof at parent or route expiry", async () => {
  const t = await contextFixture();
  try {
    await sql`insert into platform.bans(id,scope,person_id,reason,banned_by) values('context-ban','person',${owner.personId},'fixture','fixture')`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`delete from platform.bans`;
    await sql`update platform.phone_identities set hold='recycled_number' where person_id=${owner.personId}`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`update platform.phone_identities set hold=null where person_id=${owner.personId}`;
    await sql`update platform.people set lowest_age=17 where id=${owner.personId}`;
    expect((await t.http.context(t.input)).status).toBe(403);
    await sql`update platform.people set lowest_age=30 where id=${owner.personId}`;
    const people = new PgPeopleStore(sql);
    const membership = await people.getMembership(owner.personId, owner.app);
    if (!membership) throw new Error("Expected the verified profile fixture membership");
    expect(await people.saveSignupAge(membership, "+12125550100", "fixture-phone-hash", { initialMinorAge: 17, eligibleAt: now + 1 }, now)).toBe(true);
    expect((await t.http.context(t.input)).status).toBe(403);
    expect(await store.propose(owner, input(), now)).toBeNull();
    expect(await store.propose(owner, input(), now + 1)).toMatchObject({ status: "pending" });
    await sql`delete from platform.signup_eligibility where person_id=${owner.personId}`;
    await sql`update platform.inbound set arrived_at=${new Date(now - 299_000)} where id='msg:blooio:consent-identity'`;
    expect((await t.http.context(t.input)).body.expiresAt).toBe(now+1000);
    await sql`update platform.inbound set arrived_at=${new Date(now)} where id='msg:blooio:consent-identity'`;
    t.http.clock.advance(119_000);
    expect((await t.http.context(t.input)).body.expiresAt).toBe(now+120_000);
  } finally { await t.stop(); }
});


test("scoped collection endpoint enforces shared grammar and exact original scope through the owning SQL transaction", async () => {
  const f = await ownerProofFixture();
  const http = await reviewHttp(async () => ({ userId: owner.userId, organizationId: owner.organizationId, chatId: owner.chatId }), async () => grant, f.policy);
  try {
    for (const [index, vector] of COLLECTION_COMMAND_VECTORS.entries()) {
      const batchId = randomUUID(), text = vector.text.replaceAll("11111111-1111-4111-8111-111111111111", batchId);
      const parsed = parseNetworkCollectionCommand(text);
      const proposal = parsed?.kind === "collect" ? { ...input([{ ...candidate(), connectionId: randomUUID(), source: parsed.scope.sources[0]!, observedAt: parsed.scope.windowEnd - 1 }]),
        windowStart: parsed.scope.windowStart, windowEnd: parsed.scope.windowEnd, timezone: parsed.scope.timezone,
        allowedKinds: parsed.scope.fields, retainOnDisconnect: parsed.scope.retainAcceptedOnDisconnect } : input([{ ...candidate(), connectionId: randomUUID() }]);
      const id = `scope-vector-${index}`;
      await reviewCommandTurn(f, id, text);
      const result = await http.post("collect", id, batchId, { text, proposal, networkAuthority: f.policy.authority });
      expect(result.status).toBe(vector.kind === "collect" ? 200 : 400);
      expect(await sql`select id from platform.profile_suggestion_batches where id=${batchId}`).toHaveLength(vector.kind === "collect" ? 1 : 0);
    }
    const batchId = randomUUID(), proposal = input([{ ...candidate(), connectionId: randomUUID() }]), text = collectionText(batchId, proposal);
    await reviewCommandTurn(f, "scope-mismatch", text);
    for (const changed of [{ windowStart: proposal.windowStart - 1 }, { windowEnd: proposal.windowEnd + 1 }, { timezone: "UTC" },
      { retainOnDisconnect: true }, { allowedKinds: ["goal" as const], suggestions: [{ ...proposal.suggestions[0]!, kind: "goal" as const }] }, { expiresAt: now + 86_400_001 },
      { suggestions: [{ ...proposal.suggestions[0]!, source: "google_calendar" as const }] }]) {
      expect((await http.post("collect", "scope-mismatch", batchId, { text, proposal: { ...proposal, ...changed }, networkAuthority: f.policy.authority })).status).toBe(403);
    }
    // Retrying cannot reset retention to now+24h when the original turn is older.
    await sql`update platform.inbound set arrived_at=${new Date(now - 60_000)} where id='msg:blooio:scope-mismatch'`;
    expect((await http.post("collect", "scope-mismatch", batchId, { text, proposal: { ...proposal, expiresAt: now + 86_400_000 }, networkAuthority: f.policy.authority })).status).toBe(403);
    expect(await sql`select id from platform.profile_suggestion_batches where id=${batchId}`).toHaveLength(0);
  } finally { await http.stop(); await f.stop(); }
});

test("consent context binds exact eight-key selection hash to stored scoped command and original fixed deadline", async () => {
  const t = await contextFixture();
  try {
    const proposal = input(), text = collectionText(t.input.review.batchId, proposal);
    await sql`update network.messages set body=${text} where id='in:blooio:consent-identity'`;
    const selection: NetworkCollectionSelection = { sources: [{ source: "gmail", connectionId: randomUUID() }], windowStart: proposal.windowStart,
      windowEnd: proposal.windowEnd, timezone: proposal.timezone, fields: proposal.allowedKinds, retainAcceptedOnDisconnect: false,
      pendingExpiresAt: proposal.expiresAt, expiresAt: now + 86_400_000 };
    const request: LearningConsentContextRequest = { ...t.input, review: { ...t.input.review, commandSha256: digest(text) },
      selection, selectionSha256: await hashNetworkCollectionSelection(selection) };
    expect((await t.http.context(request)).status).toBe(200);
    // Exact entry marker may locate this scoped turn, but authorizes no selected scope.
    const { selection: _selection, ...entryRequest } = request;
    expect((await t.http.context({ ...entryRequest, selectionSha256: NETWORK_LEARNING_ENTRY_SELECTION_SHA256 })).status).toBe(200);
    expect((await t.http.context({ ...entryRequest, selectionSha256: request.selectionSha256 })).status).toBe(403);
    expect((await t.http.context({ ...request, selectionSha256: digest("different DTO") })).status).toBe(403);
    for (const changed of [{ fields: ["goal" as const] }, { timezone: "UTC" }, { retainAcceptedOnDisconnect: true },
      { sources: [{ source: "google_calendar" as const, connectionId: selection.sources[0]!.connectionId }] },
      { pendingExpiresAt: now + 86_400_001 }, { expiresAt: now + 86_400_001 }, { windowStart: selection.windowStart - 1 }]) {
      const altered = { ...selection, ...changed };
      expect((await t.http.context({ ...request, selection: altered, selectionSha256: await hashNetworkCollectionSelection(altered) })).status).toBe(403);
    }
    expect((await t.http.context({ ...request, selection: { ...selection, personId: owner.personId } } as unknown as LearningConsentContextRequest)).status).toBe(400);
    await sql`update platform.inbound set arrived_at=${new Date(now - 1000)} where id='msg:blooio:consent-identity'`;
    expect((await t.http.context(request)).status).toBe(403);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  } finally { await t.stop(); }
});

test("claimed collection store and Cloud owner independently refuse help, scope drift and widened retry expiry", async () => {
  const f = await ownerProofFixture();
  const batchId = randomUUID(), proposal = input(), text = collectionText(batchId, proposal);
  try {
    await reviewCommandTurn(f, "independent-collect", text);
    const claim = { batchId, turnId: "msg:blooio:independent-collect", requestSha256: digest("independent envelope"), commandSha256: digest(text) };
    let sourceCalls = 0;
    const guarded = new ProfileSuggestions(sql, async () => { sourceCalls++; return grant; });
    expect(await guarded.propose(owner, { ...proposal, timezone: "UTC" }, now, claim)).toBeNull();
    expect(sourceCalls).toBe(0);
    const context: SuggestionTurnIdentity = { ...f.context, action: "collect", batchId, messageId: "independent-collect",
      commandSha256: digest(text), pendingExpiresAt: proposal.expiresAt, collectionProposal: proposal };
    expect(await f.read({ ...context, collectionProposal: { ...proposal, retainOnDisconnect: true } })).toBeNull();
    expect(f.calls).toBe(0);
    expect(await f.read(context)).toEqual({ ...f.identity, validUntil: now + 30_000 });
    await sql`update network.messages set body=${`collect ${batchId}`} where id='in:blooio:independent-collect'`;
    expect(await guarded.propose(owner, proposal, now, { ...claim, commandSha256: digest(`collect ${batchId}`) })).toBeNull();
    expect(await f.read({ ...context, commandSha256: digest(`collect ${batchId}`) })).toBeNull();
    await sql`update network.messages set body=${text} where id='in:blooio:independent-collect'`;
    await sql`update platform.inbound set arrived_at=${new Date(now - 1000)} where id='msg:blooio:independent-collect'`;
    expect(await guarded.propose(owner, { ...proposal, expiresAt: now + 86_400_000 }, now, claim)).toBeNull();
    expect(sourceCalls).toBe(0);
    expect(await sql`select id from platform.profile_suggestion_batches`).toHaveLength(0);
  } finally { await f.stop(); }
});


test("accepting Google profile intake preserves private provenance but cannot enter actual matcher input", async () => {
  const batch = (await store.propose(owner, input([
    { ...candidate(), scope: "matchable" },
    { ...candidate(), source: "google_calendar", value: "I enjoy kayaking", tags: ["kayaking"], scope: "matchable" },
    { ...candidate(), source: "gmail", value: "I enjoy camping", tags: ["camping"], scope: "agent_private" },
  ]), now))!;
  expect((await store.decide(owner, { batchId: batch.id, revision: batch.revision,
    decisions: batch.suggestions.map(s => ({ suggestionId: s.id, action: "accept" as const, scope: s.scope })) }, now)).kind).toBe("saved");
  const stored = await sql`select id,source,provenance,privacy_scope,status,value from network.facets where member_id='owned-member' order by source`;
  expect(stored).toHaveLength(3);
  expect(stored.every((f: any) => f.id.startsWith("source-suggestion:") && f.provenance === "inferred" && f.status === "confirmed")).toBe(true);
  expect(stored.map((f: any) => f.privacy_scope).sort()).toEqual(["agent_private", "matchable", "matchable"]);
  expect((await facets()).map(f => f.source).sort()).toEqual(["gmail", "gmail", "google_calendar"]);
  expect((await facets()).every(f => (f as { learningPurpose?: string }).learningPurpose === "network_profile_learning_v1")).toBe(true);
  // A normal member-stated fact is a positive control: the source fence must not erase unrelated eligibility.
  await sql`insert into network.facets(id,app_id,member_id,kind,value,tags,privacy_scope,provenance,source,status)
    values('member-stated-control','ntwrk','owned-member','interest','I enjoy hiking',array['hiking'],'matchable','said','chat','confirmed')`;
  const matching = await loadSnapshot(sql, now, { app: "ntwrk" });
  expect(matching.facets.map(f => f.id)).toEqual(["member-stated-control"]);
  const world = buildWorld(matching, resolveConfig({}), localEmbed);
  expect(world.input.facets.map(f => f.id)).toEqual(["member-stated-control"]);
  expect(world.members.get("owned-member")?.match.map(f => f.id)).toEqual(["member-stated-control"]);
  expect(world.members.get("owned-member")?.tags.has("climbing")).toBe(false);
  expect(world.members.get("owned-member")?.tags.has("kayaking")).toBe(false);
  expect(world.members.get("owned-member")?.tags.has("hiking")).toBe(true);
  expect(await sql`select id from network.facets where source in ('gmail','google_calendar')`).toHaveLength(3);
});


test("Google intake cannot supply background bias or age-verification tags even after private acceptance", async () => {
  const batch = (await store.propose(owner, input([{ ...candidate(), tags: ["verify:age:fail"], scope: "agent_private" }]), now))!;
  expect((await store.decide(owner, { batchId: batch.id, revision: 1,
    decisions: [{ suggestionId: batch.suggestions[0]!.id, action: "accept" }] }, now)).kind).toBe("saved");
  const biasClock = new SimClock(now);
  const service = new NetworkService({ url: `${base}/${db}`, clock: biasClock, env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc" }], notify: false, log: () => {} });
  try {
    // Invoke the real background eligibility method against the same accepted stored fact.
    const age = service as unknown as { verifiedAdult(personId: string, app: "ntwrk"): Promise<boolean> };
    expect(await age.verifiedAdult(owner.personId, "ntwrk")).toBe(true);
    await sql`insert into network.facets(id,app_id,member_id,kind,value,tags,privacy_scope,provenance,source,status)
      values('staff-age-fail-control','ntwrk','owned-member','fact','age check failed',array['verify:age:fail'],'agent_private','said','chat','confirmed')`;
    expect(await age.verifiedAdult(owner.personId, "ntwrk")).toBe(false);
    await sql`delete from network.facets where id='staff-age-fail-control'`;
    // Existing connected-source stores may contain derived appearance tags. The source-purpose
    // fence must exclude these too, independently of today's collection tag-validator grammar.
    await sql`update network.members set joined_at=${new Date(now - 2 * 86_400_000)} where id='owned-member'`;
    const ratingTags = ['appearance:face=0.20','appearance:body=0.20','appearance:overall=0.20','appearance:conf=1.00'];
    await sql`insert into network.facets(id,app_id,member_id,kind,value,tags,privacy_scope,provenance,source,status)
      values('legacy-google-derived-control','ntwrk','owned-member','fact','connected source derived fact',${sql.array(ratingTags,"TEXT")},'agent_private','inferred','google_calendar','confirmed')`;
    const runtime = service.runtimeFor("ntwrk")!;
    const noGoogle = await service.weeklyBias(runtime, true);
    expect(Object.keys(noGoogle!.report.groups)).toEqual(["unrated"]);
    await sql`insert into network.facets(id,app_id,member_id,kind,value,tags,privacy_scope,provenance,source,status)
      values('staff-appearance-control','ntwrk','owned-member','fact','staff rating',${sql.array(ratingTags,"TEXT")},'agent_private','said','chat','confirmed')`;
    biasClock.advance(1);
    const hasControl = await service.weeklyBias(runtime, true);
    expect(Object.keys(hasControl!.report.groups)).toEqual(["q1"]);
    expect(await sql`select id from network.facets where source in ('gmail','google_calendar')`).toHaveLength(2);
    expect((await facets()).find(f => f.id.startsWith('source-suggestion:'))).toMatchObject({ source: 'gmail', scope: 'agent_private', confirmedByMember: true, learningPurpose: 'network_profile_learning_v1' });
  } finally { await service.close(); }
});
