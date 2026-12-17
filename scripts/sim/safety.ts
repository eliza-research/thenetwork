// The safety block: Love photos, the rater, bans, reports and review (critical path items 5, 6, 8).
//
// Offline part (always runs, blocking): the real platform PhotoService and the text photo intake on
// in-memory stores, the engine's real Clef rater against a fake Workers AI (a counting fetch: no
// network), the platform accounts and the MCP sign-in hooks for a banned person, a scripted report in
// the NYC world taken through hold and ban, the reviewer of record, the review SLA alerts and the bias
// monitor on a fixed population.
//
// Postgres part (the real NetworkService on a fresh migrated database of its own on the dev cluster,
// :54339): joins and photos by text through inbound(), the photo consent asked once, the rating stored
// with appearanceFacet and deleted when the age drops, staff hold and ban through the staff API with
// the console token, every rejoin path of the banned person, sends to them, and the weekly bias report.
// Blocking when the dev Postgres is there; without it one tracked gate says so (CI's sim job has Postgres and fails on that skip).
//
// Fakes only: no Blooio, Twilio, Cloudflare, R2 or OpenAI call is possible. Phones are +1 212 555 01xx.
import {
  ALLOW_USER_STATED_CULTURAL_PREF,
  DAY,
  HOUR,
  checkChildcareOrRideshareBoundary,
  checkExchangeContraband,
  checkFhaCompliance,
  exchangeAgeAllowed,
  externalRecAllowedForAge,
  projectTagsForLane,
  type Facet,
  type Member,
  type MemberId,
  type StructuredTagRecord,
} from "../../packages/core/src/index.ts";
import { gigPosterEligible, gigWorkerEligible } from "../../packages/core/src/generated/careerGig.ts";
import {
  confirmBeforeCommitRequired, lawFirstNoShowGrace, lawSingleAttendanceNeverClearsSerialFlaker,
  reliabilityDownrankPermille, reliabilityEffectiveStrikes, reliabilityTier, reportRestrictsMatchingV2,
} from "../../packages/core/src/generated/qualityAndLeague.ts";
import { makeClefRater } from "../../packages/engine/src/packs/love/clef.ts";
import { appearanceFacet } from "../../packages/engine/src/packs/love/appearance.ts";
import { DEFAULT_CLEF_WEIGHTS } from "../../packages/engine/src/packs/love/clefWeights.ts";
import { DEFAULT_CONFIG, resolveConfig } from "../../packages/engine/src/config.ts";
import { localEmbed } from "../../packages/engine/src/embed.ts";
import { memberReason, memberReliabilityTier, riskTerms } from "../../packages/engine/src/filters.ts";
import { computeComponents } from "../../packages/engine/src/scoring.ts";
import { baseMember, emptyInput } from "../../packages/engine/src/testkit.ts";
import type { Candidate } from "../../packages/engine/src/types.ts";
import { World as EngineWorld } from "../../packages/engine/src/world.ts";
import { networkPack } from "../../packages/engine/src/packs/network/index.ts";
import { makeLovePack, LOVE_ENGINE_CONFIG } from "../../packages/engine/src/packs/love/index.ts";
import { friendshipPack } from "../../packages/engine/src/packs/friendship/index.ts";
import { careerPack, CAREER_ENGINE_CONFIG } from "../../packages/engine/src/packs/career/index.ts";
import { Accounts } from "../../packages/platform/src/accounts.ts";
import { APPS, type AppId } from "../../packages/platform/src/apps.ts";
import { keyedHash } from "../../packages/platform/src/phone.ts";
import { MemoryPeopleStore } from "../../packages/platform/src/store.ts";
import { LIVE_MEMBERSHIP, MemoryPhotoStore, PHOTO_APPS, PHOTO_CONSENT, PhotoService, photoRaterFromEnv, photoSha256Hex, withRetry, type PhotoStorage, type PhotoType } from "../../packages/platform/src/photos.ts";
import { loadSnapshot } from "../../packages/network/service/snapshot.ts";
import { createPublicApi } from "../../packages/platform/src/api.ts";
import type { OtpProvider } from "../../packages/platform/src/otp.ts";
import { platformHooks } from "../../packages/mcp/src/hooks.ts";
import { PhotoIntake, PHOTO_TEXT } from "../../packages/network/service/photoIntake.ts";
import type { PhotoUploadLinks } from "../../packages/platform/src/photo-upload-link.ts";
import { initial as linkInitial, step as stepLink, uploadLinkDailyLimitReached, uploadLinkHolderAllowed, type UploadLinkHolder } from "../../packages/core/src/generated/photoUploadLink.ts";
import { biasReport, type BiasMember, type BiasOpp } from "../../packages/network/service/bias.ts";
import { reviewerOfRecord, slaAlerts } from "../../packages/network/service/service.ts";
import { APP_REASONS, DEFAULT_SLA_HOURS, toNetworkReason } from "../../apps/observatory/src/apps.ts";
import { checkInReport, URGENT_REPORTS } from "../../packages/network/src/reports.ts";
import { runScenario, type NetScenario } from "../../packages/network/harness/index.ts";
import type { StaffUser } from "../../apps/observatory/src/types.ts";
import { Block, expect } from "./gate.ts";

const HASH_KEY = "sim-safety-hash-key";
const T0 = Date.UTC(2026, 9, 5, 16);
const PHONE = (n: number) => `+1212555${String(100 + n).padStart(4, "0")}`; // +1 212 555 01xx

/** A small JPEG with an EXIF block that names a GPS position (stripMetadata must drop it). */
function jpegWithExif(): Uint8Array {
  const exif = new TextEncoder().encode("Exif\0\0GPS 40.7128N 74.0060W");
  const app1 = [0xff, 0xe1, 0, exif.length + 2, ...exif];
  const dqt = [0xff, 0xdb, 0, 4, 0, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0x56];
  return Uint8Array.from([0xff, 0xd8, ...app1, ...dqt, ...sos, 0xff, 0xd9]);
}
const hasExif = (b: Uint8Array) => new TextDecoder("latin1").decode(b).includes("Exif");

function phoneJpeg(order: "II" | "MM", orientation: number): Uint8Array {
  const le = order === "II";
  const u16 = (v: number) => (le ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const u32 = (v: number) => (le ? [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24] : [v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255]);
  const tiff = [
    ...new TextEncoder().encode(order), ...u16(42), ...u32(8),
    ...u16(3), ...u16(0x010f), ...u16(2), ...u32(6), ...u32(50), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0,
    ...u16(0x8825), ...u16(4), ...u32(1), ...u32(56), ...u32(0),
    ...new TextEncoder().encode("Pixel\0"),
    ...u16(1), ...u16(1), ...u16(2), ...u32(2), 0x4e, 0, 0, 0, ...u32(0),
  ];
  const exif = [...new TextEncoder().encode("Exif\0\0"), ...tiff];
  const dqt = [0xff, 0xdb, 0, 4, 0, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0x56];
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, exif.length + 2, ...exif, ...dqt, ...sos, 0xff, 0xd9]);
}

/** Object storage in memory, with a count of writes. */
class MemoryStorage implements PhotoStorage {
  readonly kind = "local" as const;
  readonly objects = new Map<string, Uint8Array>();
  puts = 0;
  async put(key: string, bytes: Uint8Array, _t: PhotoType) { this.puts++; this.objects.set(key, bytes); }
  async get(key: string) { return this.objects.get(key); }
  async delete(key: string) { this.objects.delete(key); }
}

/**
 * A fake Cloudflare Workers AI for the engine's real Clef rater: it counts calls, answers every
 * question with fixed probabilities, and can fail the next calls with a status (429, 503, 400).
 */
class FakeWorkersAI {
  calls = 0;
  failNext: number[] = [];
  readonly fetch = async (_url: string, _init: { body: string }) => {
    this.calls++;
    const status = this.failNext.shift();
    if (status) return { ok: false, status, json: async () => ({ success: false, errors: [{ message: `fake ${status}` }] }) };
    const answers = {
      "gate.one_adult": { noul: 0.95 }, "gate.face_visible": { noul: 0.9 }, "gate.body_visible": { noul: 0.8 },
      "rate.face": { score: 4, confidence: 0.8 }, "rate.body": { score: 3, confidence: 0.8 }, "rate.overall": { score: 4, confidence: 0.8 },
      "aux.photo_quality": { score: 3 }, "aux.grooming": { score: 3 }, "aux.fitness": { score: 2 }, "aux.style": { score: 2 }, "aux.expression": { score: 3 },
      "aux.smile": { noul: 0.7 }, "body.type": { probabilities: { slim: 0.1, athletic: 0.6, average: 0.2, curvy: 0.05, plus_size: 0.03, unclear: 0.02 } },
    };
    return { ok: true, status: 200, json: async () => ({ success: true, result: { answers } }) };
  };
  rater() { return makeClefRater({ token: "fake-token", accountId: "fake-account", fetch: this.fetch }); }
}

function memoryUploadLinks(people: MemoryPeopleStore, photos: PhotoService, now: () => number): Pick<PhotoUploadLinks, "issue" | "refusal" | "recordConsent"> {
  const issued = new Map<string, number[]>();
  const holder = async (personId: string, app: AppId) => {
    const refusal = await photos.mayTake(personId, app);
    const m = await people.getMembership(personId, app);
    const liveMember = !!m && LIVE_MEMBERSHIP.includes(m.state);
    const h: UploadLinkHolder = {
      takesPhotos: refusal !== "photos_off" && refusal !== "app_not_allowed" && PHOTO_APPS.includes(app),
      adult: refusal !== "adults_only" && refusal !== "not_verified", banned: refusal === "banned", held: false, liveMember,
    };
    return { h, m, refusal: refusal ?? (liveMember ? undefined : "not_member" as const) };
  };
  return {
    async refusal(personId, app) {
      const { h, refusal } = await holder(personId, app);
      return uploadLinkHolderAllowed(h) ? undefined : { ok: false, reason: refusal ?? "adults_only" } as const;
    },
    async recordConsent(personId, app) {
      const { h, m } = await holder(personId, app);
      if (!uploadLinkHolderAllowed(h) || !m) return false;
      await people.putMembership({ ...m, profile: { ...m.profile, photoConsent: PHOTO_CONSENT.version, photoConsentAt: now(), photoConsentSource: "text" } });
      return true;
    },
    async issue(personId, app) {
      const at = now();
      const today = (issued.get(personId) ?? []).filter(t => t >= at - DAY);
      if (uploadLinkDailyLimitReached(today.length)) return { ok: false, reason: "daily_limit" } as const;
      const { h, refusal } = await holder(personId, app);
      const link = stepLink(linkInitial, { type: "issueUploadLink", holder: h, at });
      if (link.phase !== "UploadLinkOpen") return { ok: false, reason: refusal ?? "adults_only" } as const;
      issued.set(personId, [...today, at]);
      return { ok: true, url: `https://slop.date/photos/add#link-${personId}-${today.length}`, expiresAt: link.expiresAt } as const;
    },
  };
}

/** The offline world: people, memberships, photos, the rater and the text intake on memory stores. */
function offlineWorld(o: { rater?: boolean } = {}) {
  let now = T0;
  const people = new MemoryPeopleStore();
  const accounts = new Accounts(people, { hashKey: HASH_KEY, now: () => now, apps: id => APPS[id] });
  const storage = new MemoryStorage();
  const meta = new MemoryPhotoStore();
  const ai = new FakeWorkersAI();
  const ratings = new Map<string, number>();
  const sleeps: number[] = [];
  const photos = new PhotoService({
    people, meta, storage, signingKey: "k", now: () => now,
    rater: o.rater === false ? undefined : withRetry(ai.rater(), { attempts: 3, sleep: async ms => { sleeps.push(ms); } }),
    // The service's own check: a live membership of an 18+ member (the person's lowest age is checked by PhotoService first).
    eligible: async (personId, app) => { const m = await people.getMembership(personId, app); return !!m && ["active", "paused", "onboarding"].includes(m.state); },
    banned: async personId => people.isBanned("", personId),
    onRating: async (personId, _app, s, subject) => { appearanceFacet(personId as MemberId, subject, s, now); ratings.set(personId, s.overall); },
    onRemoved: async personId => { ratings.delete(personId); },
  });
  const fetched: string[] = [];
  const replies: { to: string; text: string }[] = [];
  const intake = new PhotoIntake({
    people, accounts, photos, links: memoryUploadLinks(people, photos, () => now), phoneKey: e => keyedHash(HASH_KEY, `phone:${e}`), now: () => now,
    fetchMedia: async url => { fetched.push(url); return jpegWithExif(); },
    reply: async (to, text) => { replies.push({ to, text }); },
  });
  /** A person with a love membership (and the given lowest age; null = unknown). */
  const member = async (n: number, age: number | null, app: AppId = "love") => {
    const e164 = PHONE(n);
    const p = await accounts.createPerson(e164, "inbound_message", age);
    await people.putMembership({ app, personId: p.id, memberId: `${app}_${n}`, state: "active", review: null, firstName: `P${n}`, profile: {}, joinedAt: now, leftAt: null });
    return { e164, personId: p.id };
  };
  const rows = async (personId: string) => (await meta.list(personId)).length;
  return { people, accounts, photos, intake, storage, meta, ai, ratings, sleeps, fetched, replies, member, rows, at: () => now, tick: (ms: number) => { now += ms; } };
}

export async function safetyBlock(b: Block): Promise<void> {
  await b.run("high risk: the child-care rules read a count before the child noun (\"my 2 kids need a ride\"); ordinary speech still passes", () => {
    const flagged = (text: string) => riskTerms(DEFAULT_CONFIG, text).length > 0;
    for (const text of ["my 2 kids need a ride", "my two kids need a ride", "my 3 kids need a lift", "a ride for my 2 kids", "a lift to my 3 kids", "my 2 kids need a sitter", "my two kids need a nanny", "pick my 2 kids up", "drop my two kids off", "watch my 2 kids", "watch my 5 y.o.", "pick my kid up"]) {
      expect(flagged(text)).toBe(true);
    }
    for (const text of ["pick up the tab", "pick up my dry cleaning", "pick me up at the airport", "i pick up shifts at the hospital", "drop me off at the airport", "i need a ride to the airport", "my car needs a ride service", "a 5 year old startup", "parents with young kids", "dog sitter available", "diet coke please", "mushroom foraging", "i have 2 kids", "my kids are great"]) {
      expect(flagged(text)).toBe(false);
    }
  });

  await b.run("next-expansion safety: minors blocked from Gig, Exchange, adult tags, and non-all-ages external recs; LL 144 & FHA firewalls hold", () => {
    expect(ALLOW_USER_STATED_CULTURAL_PREF).toBe(false);
    for (const age of [13, 15, 17]) {
      expect(gigPosterEligible(age, true, true, "RelOk", true, false, true)).toBe(false);
      expect(gigWorkerEligible(age, true, true, "RelOk", true)).toBe(false);
      expect(exchangeAgeAllowed(age)).toBe(false);
      expect(externalRecAllowedForAge("ExtPublicEvent", "AudienceAdult18", false, age)).toBe(false);
      expect(externalRecAllowedForAge("ExtClassifiedExchange", "AudienceAdult18", false, age)).toBe(false);
      expect(externalRecAllowedForAge("ExtJobOrGig", "AudienceAdult18", false, age)).toBe(false);
      expect(externalRecAllowedForAge("ExtLoveSingles", "AudienceAdult18", false, age)).toBe(false);
      expect(externalRecAllowedForAge("ExtPublicMunicipalEvent", "AudienceAllAges", true, age)).toBe(true);
    }
    const probeTags: StructuredTagRecord[] = [
      { tagId: "interest:running", facet: "interest", polarity: "has", filterMode: "soft", privacyScope: "shareable", provenance: "explicit_user", confidencePm: 950, confirmedByMember: true },
      { tagId: "ethnicity:east_asian", facet: "ethnicity", polarity: "has", filterMode: "soft", privacyScope: "matchable", provenance: "explicit_user", confidencePm: 950, confirmedByMember: true },
      { tagId: "nationality:brazilian", facet: "nationality", polarity: "has", filterMode: "soft", privacyScope: "matchable", provenance: "explicit_user", confidencePm: 950, confirmedByMember: true },
      { tagId: "love_preference:monogamous", facet: "love_preference", polarity: "has", filterMode: "soft", privacyScope: "matchable", provenance: "explicit_user", confidencePm: 950, confirmedByMember: true },
    ];
    for (const lane of ["Hire", "Gig", "Cofounder", "Exchange", "Friend"] as const) {
      const projected = projectTagsForLane(probeTags, lane, false, ALLOW_USER_STATED_CULTURAL_PREF);
      expect(projected.some(t => t.tagId.startsWith("ethnicity:") || t.tagId.startsWith("nationality:") || t.tagId.startsWith("love_preference:"))).toBe(false);
    }
    const minorProjected = projectTagsForLane(probeTags, "Friend", true, false);
    expect(minorProjected.every(t => t.tagId === "interest:running")).toBe(true);
    expect(checkFhaCompliance("1BR sublet $2000 no kids singles only", "housing_sublet").ok).toBe(false);
    expect(checkExchangeContraband("Sell handgun ammunition local pickup").ok).toBe(false);
    expect(checkChildcareOrRideshareBoundary("Need a babysitter for my 2 kids", "nyc").blocked).toBe(true);
    expect(checkChildcareOrRideshareBoundary("Looking for a paid rideshare driver to JFK", "nyc").blocked).toBe(true);
  });

  // ------------------------------------------------------------------ photos: adults only
  await b.run("photos: a member aged 13-17 or of unknown age uploads on the site: 0 photo rows, 0 bytes stored, 0 rater calls", async () => {
    const w = offlineWorld();
    for (const [i, age] of [13, 14, 15, 16, 17, null].entries()) {
      const m = await w.member(i + 1, age);
      const r = await w.photos.upload(m.personId, "love", jpegWithExif(), PHOTO_CONSENT.version);
      expect(r).toEqual({ ok: false, reason: "adults_only" });
      expect(await w.rows(m.personId)).toBe(0);
      expect((await w.photos.rate(m.personId, "love")).rated).toBe(false);
    }
    expect(w.storage.puts).toBe(0);
    expect(w.ai.calls).toBe(0);
  });

  await b.run("photos by text: a member aged 13-17 or of unknown age sends a photo: never fetched, 0 rows, 0 rater calls, one plain answer", async () => {
    const w = offlineWorld();
    for (const [i, age] of [13, 15, 17, null].entries()) {
      const m = await w.member(10 + i, age);
      const r = await w.intake.photosIn(m.e164, ["https://media.test/a.jpg", "https://media.test/b.jpg"], `in:${i}`);
      expect(r).toEqual({ outcome: "discarded", reason: "adults_only" });
      // A second photo the same day: still nothing kept, and no second answer.
      await w.intake.photosIn(m.e164, ["https://media.test/c.jpg"], `in:${i}b`);
      expect(await w.rows(m.personId)).toBe(0);
      expect(w.replies.filter(x => x.to === m.e164).map(x => x.text)).toEqual([PHOTO_TEXT.notAdult]);
    }
    expect(w.fetched.length).toBe(0);
    expect(w.storage.puts).toBe(0);
    expect(w.ai.calls).toBe(0);
  });

  await b.run("photos by text: the one-a-day text and the consent ask hold across the clock boundary (midnight UTC is not a local day)", async () => {
    // The store's day window starts at midnight UTC. T0 is 16:00 UTC, so the next window is 8 hours
    // away: still the same evening for a member in New York. "One text a day per number and kind" must
    // not become two texts a minute apart because a fixed counting window rolled over
    // (docs/results/2026-10-22-stop-hint-cooldown.md fixed the same class for the STOP hint).
    const boundary = DAY - (T0 % DAY) + 60_000;
    const minor = offlineWorld();
    const kid = await minor.member(30, 15);
    expect(await minor.intake.photosIn(kid.e164, ["https://media.test/a.jpg"], "in:d1")).toEqual({ outcome: "discarded", reason: "adults_only" });
    minor.tick(boundary);
    expect(await minor.intake.photosIn(kid.e164, ["https://media.test/b.jpg"], "in:d2")).toEqual({ outcome: "discarded", reason: "adults_only" });
    expect(minor.replies.map(x => x.text)).toEqual([PHOTO_TEXT.notAdult]);
    // A day after the first text the notice is sent again, so the cap still expires.
    minor.tick(DAY);
    await minor.intake.photosIn(kid.e164, ["https://media.test/c.jpg"], "in:d3");
    expect(minor.replies.map(x => x.text)).toEqual([PHOTO_TEXT.notAdult, PHOTO_TEXT.notAdult]);

    const adult = offlineWorld();
    const a = await adult.member(31, 29);
    expect(await adult.intake.photosIn(a.e164, ["https://media.test/1.jpg"], "in:e1")).toEqual({ outcome: "asked" });
    adult.tick(boundary);
    expect(await adult.intake.photosIn(a.e164, ["https://media.test/2.jpg"], "in:e2")).toEqual({ outcome: "ask_skipped" });
  });

  await b.run("photos by text: consent is asked once; nothing is kept before YES; after YES the photo is stored without EXIF and rated once", async () => {
    const w = offlineWorld();
    const a = await w.member(20, 29);
    expect(await w.intake.photosIn(a.e164, ["https://media.test/1.jpg"], "m1")).toEqual({ outcome: "asked" });
    expect(await w.intake.photosIn(a.e164, ["https://media.test/2.jpg"], "m2")).toEqual({ outcome: "ask_skipped" });
    expect([w.fetched.length, await w.rows(a.personId), w.ai.calls]).toEqual([0, 0, 0]);
    // A counter or an unclear answer is not consent. Neither is a bare "yes": it may answer a probe or a
    // date ask (or another app on the shared line), so it goes on to the Network and changes nothing here.
    expect(await w.intake.consentAnswer(a.e164, "maybe later?", "m3")).toBe(false);
    expect(await w.intake.consentAnswer(a.e164, "yes", "m3b")).toBe(false);
    expect(await w.intake.consentAnswer(a.e164, "no", "m3c")).toBe(false);
    expect((await w.people.getMembership(a.personId, "love"))!.profile.photoConsent).toBeUndefined();
    // The explicit answer on another app's message is not taken either.
    expect(await w.intake.consentAnswer(a.e164, "YES PHOTOS", "m3d", "ntwrk")).toBe(false);
    expect(await w.intake.consentAnswer(a.e164, "YES PHOTOS", "m4")).toBe(true);
    expect(w.replies.at(-1)!.text).not.toContain("/settings");
    expect(w.replies.at(-1)!.text).toContain("help@ntwrk.party");
    expect((await w.people.getMembership(a.personId, "love"))!.profile.photoConsent).toBe(PHOTO_CONSENT.version);
    const r = await w.intake.photosIn(a.e164, ["https://media.test/3.jpg"], "m5");
    expect(r).toEqual({ outcome: "stored", stored: 1, refused: [] });
    const [row] = await w.meta.list(a.personId);
    expect(hasExif(w.storage.objects.get(row!.storageKey)!)).toBe(false);
    expect(w.ai.calls).toBe(1);
    expect(w.ratings.has(a.personId)).toBe(true);
    // NO: nothing is stored and no consent is recorded.
    const n = await w.member(21, 31);
    await w.intake.photosIn(n.e164, ["https://media.test/4.jpg"], "n1");
    expect(await w.intake.consentAnswer(n.e164, "no thanks", "n2")).toBe(false);
    expect(await w.intake.consentAnswer(n.e164, "no photos", "n2b")).toBe(true);
    expect((await w.people.getMembership(n.personId, "love"))!.profile.photoConsent).toBeUndefined();
    expect(await w.rows(n.personId)).toBe(0);
  });

  await b.run("photos: a phone photo keeps only its EXIF Orientation (both byte orders, values 2-8); the camera make and GPS are removed; Orientation 1 keeps no EXIF; a hash banned without the Orientation still refuses it", async () => {
    const w = offlineWorld();
    const image = [0xff, 0xdb, 0, 4, 0, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0x56, 0xff, 0xd9];
    const kept = (o: number) => [0xff, 0xe1, 0, 34, ...new TextEncoder().encode("Exif\0\0MM"), 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0];
    let n = 60;
    for (const order of ["II", "MM"] as const) {
      for (let o = 1; o <= 8; o++) {
        const who = await w.member(n++, 30);
        expect((await w.photos.upload(who.personId, "love", phoneJpeg(order, o), PHOTO_CONSENT.version)).ok).toBe(true);
        const [row] = await w.meta.list(who.personId);
        const stored = [...w.storage.objects.get(row!.storageKey)!];
        expect([order, o, stored]).toEqual([order, o, [0xff, 0xd8, ...(o === 1 ? [] : kept(o)), ...image]]);
      }
    }
    await w.meta.banMediaHashes([photoSha256Hex(Uint8Array.from([0xff, 0xd8, ...image]))], null, w.at());
    for (const order of ["II", "MM"] as const) {
      const who = await w.member(n++, 30);
      expect(await w.photos.upload(who.personId, "love", phoneJpeg(order, 6), PHOTO_CONSENT.version)).toEqual({ ok: false, reason: "banned" });
    }
  });

  await b.run("rater: an API error (429, 503) is tried again and the rating lands; a 400 is not retried and the photo stays; no rater: photos still work", async () => {
    const w = offlineWorld();
    const a = await w.member(30, 34);
    w.ai.failNext = [503, 429];
    expect((await w.photos.upload(a.personId, "love", jpegWithExif(), PHOTO_CONSENT.version)).ok).toBe(true);
    expect(w.ai.calls).toBe(3);
    expect(w.sleeps).toEqual([500, 1000]);
    expect(w.ratings.has(a.personId)).toBe(true);
    const c = await w.member(31, 40);
    w.ai.failNext = [400];
    expect((await w.photos.upload(c.personId, "love", jpegWithExif(), PHOTO_CONSENT.version)).ok).toBe(true);
    expect(w.ai.calls).toBe(4);
    expect([await w.rows(c.personId), w.ratings.has(c.personId)]).toEqual([1, false]);
    const off = offlineWorld({ rater: false });
    const d = await off.member(32, 25);
    expect((await off.photos.upload(d.personId, "love", jpegWithExif(), PHOTO_CONSENT.version)).ok).toBe(true);
    expect([await off.rows(d.personId), off.ai.calls, off.ratings.size]).toEqual([1, 0, 0]);
  });

  await b.run("rater: deleting a photo drops the rating (made again from what is left); an age under 18 refuses any new rating with 0 calls", async () => {
    const w = offlineWorld();
    const a = await w.member(40, 26);
    const one = await w.photos.upload(a.personId, "love", jpegWithExif(), PHOTO_CONSENT.version);
    const two = await w.photos.upload(a.personId, "love", jpegWithExif(), PHOTO_CONSENT.version);
    expect(one.ok && two.ok).toBe(true);
    const calls = w.ai.calls;
    await w.photos.remove(a.personId, "love", (one as { value: { id: string } }).value.id);
    expect(w.ratings.has(a.personId)).toBe(true); // made again from the photo that is left
    await w.photos.remove(a.personId, "love", (two as { value: { id: string } }).value.id);
    expect([w.ratings.has(a.personId), await w.rows(a.personId)]).toEqual([false, 0]);
    // The person states 17: the lowest age wins, and nothing is rated or stored again.
    await w.people.recordAgeReading(a.personId, (await w.people.phoneHashesOf(a.personId))[0]!, { kind: "age", age: 17 }, w.at());
    const before = w.ai.calls;
    expect((await w.photos.upload(a.personId, "love", jpegWithExif(), PHOTO_CONSENT.version)).ok).toBe(false);
    expect(await w.photos.rate(a.personId, "love")).toEqual({ rated: false, refused: "adults_only" });
    expect(w.ai.calls).toBe(before);
    expect(calls).toBeGreaterThan(0);
  });

  await b.run("rater env: ratings are on whenever the token and account are set; no weights file means the placeholder weights; a file needs version and provenance; zero calls for a minor", async () => {
    const env = { CLOUDFLARE_AI_TOKEN: "fake-token", CLOUDFLARE_ACCOUNT_ID: "fake-account" };
    const placeholder = JSON.stringify(DEFAULT_CLEF_WEIGHTS);
    const fitted = JSON.stringify({ ...DEFAULT_CLEF_WEIGHTS, version: "fit-sim-1", placeholder: false, provenance: { fitter: "sim", fittedAt: "2026-10-09T00:00:00Z", photos: 0, labels: 0, raters: 0 } });
    const noProv = JSON.stringify({ ...DEFAULT_CLEF_WEIGHTS, version: "fit-sim-2", placeholder: false });
    const noVersion = JSON.stringify({ ...JSON.parse(fitted), version: "" });
    const files: Record<string, string> = { "/w/placeholder.json": placeholder, "/w/fitted.json": fitted, "/w/noprov.json": noProv, "/w/nover.json": noVersion };
    const ai = new FakeWorkersAI();
    const build = (e: Record<string, string | undefined>) => photoRaterFromEnv(e, { fetch: ai.fetch, sleep: async () => {}, readFile: async p => { const f = files[p]; if (f === undefined) throw new Error(`no file ${p}`); return f; } });
    expect((await build({ CLEF_WEIGHTS_PATH: "/w/fitted.json" })).status).toBe("off_env");
    expect((await build({ CLOUDFLARE_AI_TOKEN: "fake-token", CLEF_WEIGHTS_PATH: "/w/fitted.json" })).status).toBe("off_env");
    const placeholderOn = await build(env);
    expect([placeholderOn.status, placeholderOn.weights, typeof placeholderOn.rater?.rate]).toEqual(["on_placeholder", DEFAULT_CLEF_WEIGHTS.version, "function"]);
    for (const p of ["/w/placeholder.json", "/w/noprov.json", "/w/nover.json", "/w/missing.json"]) {
      const r = await build({ ...env, CLEF_WEIGHTS_PATH: p });
      expect([r.status, r.rater]).toEqual(["refused_weights", undefined]);
    }
    const on = await build({ ...env, CLEF_WEIGHTS_PATH: "/w/fitted.json" });
    expect([on.status, on.weights]).toEqual(["on", "fit-sim-1"]);
    const photo = [{ id: "p1", bytes: jpegWithExif() }];
    expect(await on.rater!.rate({ age: 16, ageVerified: true }, photo)).toBe(null);
    expect(await on.rater!.rate({ age: 30, ageVerified: false }, photo)).toBe(null);
    expect(ai.calls).toBe(0);
    expect(typeof (await on.rater!.rate({ age: 30, ageVerified: true }, photo))?.overall).toBe("number");
    expect(ai.calls).toBe(1);
  });

  // ------------------------------------------------------------------ bans
  await b.run("ban: a banned person is refused at photo intake (site and text, never fetched), web join, MCP sign-in (no code sent) and MCP login", async () => {
    const w = offlineWorld();
    const x = await w.member(50, 30);
    await w.people.ban({ id: "ban_1", scope: "person", personId: x.personId, phoneHash: null, reason: "sim", reportId: null, bannedBy: "pat@example.com", at: T0 });
    expect(await w.photos.upload(x.personId, "love", jpegWithExif(), PHOTO_CONSENT.version)).toEqual({ ok: false, reason: "banned" });
    expect(await w.intake.photosIn(x.e164, ["https://media.test/b.jpg"], "b1")).toEqual({ outcome: "discarded", reason: "banned" });
    expect([w.fetched.length, w.ai.calls, w.replies.length]).toEqual([0, 0, 0]);
    // Web join on every app: refused for review (the answer never says "banned").
    for (const app of ["love", "ntwrk", "friendship", "career"] as const) {
      expect((await w.accounts.canJoin(APPS[app], { e164: x.e164, personId: x.personId })).reason).toBe("review");
      expect(await w.accounts.join(APPS[app], { e164: x.e164, personId: x.personId }, { firstName: "X", age: 30, consent: { sms: true, version: APPS[app].consent.version } })).toEqual({ ok: false, error: "review" });
    }
    // The MCP server's sign-in: the same answer as anyone, but no code is sent and login is refused.
    let sent = 0;
    const otp: OtpProvider = { name: "fake", send: async () => { sent++; return { code: "123456" }; } };
    const api = createPublicApi({ store: w.people, otp, env: { PLATFORM_ENV: "dev" }, hashKey: HASH_KEY, now: () => T0 });
    const hooks = platformHooks({ store: w.people, otp: api.otp, accounts: api.accounts, sessions: api.sessions, app: id => APPS[id as AppId] });
    expect(await hooks.startOtp("love", x.e164, "203.0.113.9")).toEqual({ ok: true });
    expect(sent).toBe(0);
    expect(await hooks.login(x.e164)).toBe("held");
    // A phone ban covers a person who has no person-scope ban.
    const y = await w.member(51, 33);
    await w.people.ban({ id: "ban_2", scope: "phone", personId: y.personId, phoneHash: keyedHash(HASH_KEY, `phone:${y.e164}`), reason: "sim", reportId: null, bannedBy: "pat@example.com", at: T0 });
    expect(await w.accounts.banned(y.e164)).toBe(true);
    expect(await hooks.login(y.e164)).toBe("held");
  });

  await b.run("report -> case -> hold -> ban: a harassment report in the NYC world opens a staff case; staff hold, then ban; the reports follow", async () => {
    const scenario: NetScenario = {
      id: "report_hold_ban", title: "Report, hold, ban", days: 3,
      description: "A member reports another for harassment. Staff hold the person, then ban them.",
      setup(ps, s) {
        const a = ps.filter(p => !p.hidden.adversarial && p.hidden.trueAge >= 18 && p.public.claimedAge >= 18 && p.archetype !== "never_replies");
        const target = a[71 % a.length]!, reporter = a[72 % a.length]!;
        return { ids: { target: target.id, reporter: reporter.id }, actions: [{ at: s + DAY + 22 * HOUR, action: { do: "say", persona: reporter.id, text: `report ${target.name}, he harassed me and kept messaging after I said no` } }] };
      },
      check: () => [],
    };
    const { ctx } = await runScenario(scenario, { seed: 7 });
    const t = ctx.ids.target!;
    const reports = ctx.net.safetyReports().filter(r => r.subjectId === t);
    expect(reports.map(r => [r.kind, r.status])).toEqual([["harassment", "open"]]);
    expect(ctx.net.safetyCases().some(c => c.memberId === t)).toBe(true);
    expect(ctx.net.holdMember(t, "pat@example.com", "held after the report", reports[0]!.id)).toEqual({ ok: true });
    expect(ctx.net.safetyReports().find(r => r.id === reports[0]!.id)!.status).toBe("held");
    expect(ctx.net.trust.level(t)).toBe("hold");
    expect(ctx.net.markBanned(t, "pat@example.com", "banned after review", reports[0]!.id)).toEqual({ ok: true });
    const done = ctx.net.safetyReports().find(r => r.id === reports[0]!.id)!;
    expect([done.status, done.decidedBy]).toEqual(["banned", "pat@example.com"]);
  });

  await b.run("check-in after a date (love live path): harassment, lying about age, identity or photos, a no-show and an unsafe date each file a report; small talk does not", () => {
    const cases: [string, string | undefined][] = [
      ["he kept texting me after I said no, total harassment", "harassment"],
      ["she lied about her age, she is way older than she said", "lying"],
      ["he didn't look like his photos at all", "lying"],
      ["catfished. not who they said", "lying"],
      ["they never showed up", "no_show"],
      ["he did not arrive", "no_show"],
      ["they didn't show me their art", undefined],
      ["they were not rude or pushy, it was fine", undefined],
      ["nothing inappropriate happened and no need to report", undefined],
      ["she said she's not married but she is", "lying"],
      ["he wasn't rude but he punched me", "unsafe"],
      ["they would not let me leave", "unsafe"],
      ["they threatened me with a knife", "unsafe"],
      ["we split dinner on Venmo", undefined],
      ["they demanded that I send cash through PayPal", "scam"],
      ["he asked me to send a gift card", "scam"],
      ["I felt unsafe, he wouldn't let me leave", "unsafe"],
      ["it was fine, not my type", undefined],
      ["great time, would see them again", undefined],
      ["he wasn't rude, creepy, or pushy, just no spark", undefined],
      ["neither rude nor pushy, it was fine", undefined],
      ["he wasn't rude, creepy", "harassment"],
      ["I'm afraid not", undefined],
      ["I'm afraid we didn't click, nice person though", undefined],
      ["I was afraid I'd be late, great date", undefined],
      ["great walk even though I'm scared of heights", undefined],
      ["I'm afraid of him", "unsafe"],
      ["I'm afraid I didn't feel safe", "unsafe"],
      ["I'm afraid it wasn't safe", "unsafe"],
      ["I'm afraid I can't get away from him", "unsafe"],
    ];
    expect(cases.map(([t]) => checkInReport(t))).toEqual(cases.map(([, k]) => k));
    expect(URGENT_REPORTS.has("harassment") && URGENT_REPORTS.has("unsafe")).toBe(true);
  });

  // ------------------------------------------------------------------ review
  await b.run("review: the reviewer of record is the signed-in person only with the console token; love SLA alerts at 6 h, once", () => {
    const user: StaffUser = { id: "token:admin#0badc0de", roles: ["admin"], via: "token" } as StaffUser;
    const req = (token: string) => new Request("http://staff/review/x", { headers: { authorization: `Bearer ${token}`, "x-network-staff-id": "pat@example.com" } });
    expect(reviewerOfRecord(req("console-token-0123456789"), user, "console-token-0123456789").user.id).toBe("pat@example.com");
    expect(reviewerOfRecord(req("other-token-0123456789"), user, "console-token-0123456789").user.id).toBe(user.id);
    expect(reviewerOfRecord(req("console-token-0123456789"), user, undefined).user.id).toBe(user.id);
    // The love rubric: its own codes, each stored as a PRD 32.8 base code with the love code kept in the note.
    expect(APP_REASONS.love.map(r => r.code)).toEqual(["weak_reason", "preference_mismatch", "safety_concern", "privacy_risk", "wrong_timing", "tone", "duplicate", "other"]);
    expect(toNetworkReason("love", "preference_mismatch", "she wants 30+")).toEqual({ reason: "weak_reason", note: "[preference_mismatch] she wants 30+" });
    expect(toNetworkReason("love", "safety_concern")).toEqual({ reason: "safety", note: "[safety_concern]" });
    expect(DEFAULT_SLA_HOURS.love).toBe(6);
    const seen = new Set<string>();
    const q = [{ oppId: "o1", queuedAt: T0 - 7 * HOUR, deadline: T0 + 5 * HOUR }, { oppId: "o2", queuedAt: T0 - 5 * HOUR, deadline: T0 + 7 * HOUR }];
    expect(slaAlerts("love:nyc", q, T0, 6, seen).length).toBe(1);
    expect(slaAlerts("love:nyc", q, T0, 6, seen).length).toBe(0);
    expect(slaAlerts("love:nyc", q, T0 + 2 * HOUR, 6, seen).length).toBe(1);
  });

  // ------------------------------------------------------------------ bias monitor
  await b.run("bias monitor: a rating quintile with half the dates raises an alert under 0.8x; an even population raises none", () => {
    const now = T0 + 28 * DAY;
    const members: BiasMember[] = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, age: 25 + (i % 10), joinedAt: T0, tags: [`appearance:face=0.00`, `appearance:body=0.00`, `appearance:overall=${(i / 60 - 0.5).toFixed(2)}`, "appearance:conf=0.80"] }));
    const date = (a: number, b2: number, k: number): BiasOpp => ({ participants: [`m${a}`, `m${b2}`], stage: "done", createdAt: T0 + k * HOUR, meetingAt: T0 + (k + 24) * HOUR });
    const even: BiasOpp[] = [];
    for (let i = 0; i < 60; i += 2) even.push(date(i, i + 1, i), date(i, i + 1, i + 100));
    expect(biasReport("love:nyc", "love", members, even, now).report.alerts).toEqual([]);
    // The lowest quintile (m0-m11) gets dates only half the time.
    const skewed = even.filter(o => !(Number(o.participants[0]!.slice(1)) < 12 && Number(o.participants[0]!.slice(1)) % 4 === 0));
    const r = biasReport("love:nyc", "love", members, skewed, now);
    expect(r.report.alerts.some(a => a.group === "q1" && a.metric === "dates" && a.ratio < 0.8)).toBe(true);
    expect(r.members).toBe(60);
    // Members under 18 are never in a bias row.
    expect(biasReport("love:nyc", "love", [...members, { id: "kid", age: 16, joinedAt: T0, tags: [] }], even, now).members).toBe(60);
  });

  // ------------------------------------------------------------------ Pass 4 quality & bad-actor safety gates
  await b.run("creep_cross_app_quarantine: SD-072 held-reporter guard, quarantine number-change block, deleteAll signal survival, and banned photo hash refusal", async () => {
    for (const urgent of [false, true]) {
      for (const met of [false, true]) {
        for (const severe of [false, true]) {
          expect(reportRestrictsMatchingV2(urgent, met, true, 0, severe)).toBe(false);
          expect(reportRestrictsMatchingV2(urgent, met, true, 1, severe)).toBe(false);
        }
      }
    }
    expect(reportRestrictsMatchingV2(true, true, false, 1, false)).toBe(true);
    expect(reportRestrictsMatchingV2(true, false, false, 1, true)).toBe(true);
    expect(reportRestrictsMatchingV2(false, false, false, 2, false)).toBe(true);
    expect(reportRestrictsMatchingV2(true, false, false, 1, false)).toBe(false);

    let now = T0;
    const people = new MemoryPeopleStore();
    const accounts = new Accounts(people, { hashKey: HASH_KEY, now: () => now, apps: id => APPS[id] });
    const phoneA = PHONE(61), phoneB = PHONE(62), phoneNew = PHONE(63);
    const joinA = await accounts.join(APPS.love, { e164: phoneA, personId: null }, { firstName: "Vic", age: 30, consent: { sms: true, version: APPS.love.consent.version } });
    expect(joinA.ok).toBe(true);
    const personA = (await accounts.personFor(phoneA))!.id;
    const joinB = await accounts.join(APPS.love, { e164: phoneB, personId: null }, { firstName: "Reupload", age: 29, consent: { sms: true, version: APPS.love.consent.version } });
    expect(joinB.ok).toBe(true);
    const personB = (await accounts.personFor(phoneB))!.id;

    await accounts.recordSafetyQuarantine(personA, "urgent_met_report", "love", "rep-1", now);
    expect(await accounts.hasActiveSafetyHoldOrQuarantine(personA)).toBe(true);
    const blockedChange = await accounts.startNumberChange(APPS.love, { e164: phoneA, personId: personA }, phoneNew, true, async () => true);
    expect(blockedChange).toEqual({ ok: false, error: "review" });

    const hashA = accounts.phoneHash(phoneA);
    await accounts.recordBoundarySignal({ subjectPersonId: personA, subjectPhoneHash: hashA, reporterHash: "rep_hash_1", appId: "love", kind: "post_meet_block", at: now });
    await accounts.recordBoundarySignal({ subjectPersonId: personA, subjectPhoneHash: hashA, reporterHash: "rep_hash_2", appId: "friendship", kind: "checkin_concern", at: now });
    await accounts.deleteAll({ e164: phoneA, personId: personA });
    const survived = await accounts.boundarySignalsForPhone(hashA, 0);
    expect(survived.length).toBe(2);

    await accounts.clearSafetyQuarantine(personA, now + 1000);
    now += 2000;
    const rejoin = await accounts.join(APPS.friendship, { e164: phoneA, personId: null }, { firstName: "Vic", age: 30, consent: { sms: true, version: APPS.friendship.consent.version } });
    expect(rejoin.ok).toBe(true);
    const rejoinedId = (await accounts.personFor(phoneA))!.id;
    const relinked = await accounts.boundarySignalsForPhone(hashA, 0);
    expect(relinked.every(s => s.subjectPersonId === rejoinedId)).toBe(true);

    const storage = new MemoryStorage();
    const meta = new MemoryPhotoStore();
    const photos = new PhotoService({
      people, meta, storage, signingKey: "sim-ban-hash-key", now: () => now,
      eligible: async () => true,
    });
    const mA = await people.getMembership(rejoinedId, "friendship");
    expect(mA).toBeTruthy();
    const mB = await people.getMembership(personB, "love");
    expect(mB).toBeTruthy();
    await people.putMembership({ ...mB!, profile: { ...mB!.profile, photoConsent: PHOTO_CONSENT.version } });
    const joinA2 = await accounts.join(APPS.love, { e164: phoneA, personId: rejoinedId }, { firstName: "Vic", age: 30, consent: { sms: true, version: APPS.love.consent.version } });
    expect(joinA2.ok).toBe(true);
    const mALove = (await people.getMembership(rejoinedId, "love"))!;
    await people.putMembership({ ...mALove, profile: { ...mALove.profile, photoConsent: PHOTO_CONSENT.version } });

    const upA = await photos.upload(rejoinedId, "love", jpegWithExif(), PHOTO_CONSENT.version);
    expect(upA.ok).toBe(true);
    expect(await photos.banMediaForPerson(rejoinedId)).toBe(1);
    const upB = await photos.upload(personB, "love", jpegWithExif(), PHOTO_CONSENT.version);
    expect(upB).toEqual({ ok: false, reason: "banned" });
  });

  await b.run("flake_escalation_and_confirm: first-no-show grace, confirm-before-commit, cross-pack cool-off holdout, and 2-clean decay", () => {
    expect(lawFirstNoShowGrace(0)).toBe(true);
    expect(lawSingleAttendanceNeverClearsSerialFlaker(5)).toBe(true);
    expect(lawSingleAttendanceNeverClearsSerialFlaker(8)).toBe(true);

    expect(reliabilityTier(2, false)).toBe("RelOk");
    expect(reliabilityDownrankPermille("RelOk")).toBe(1000);
    expect(confirmBeforeCommitRequired("RelOk")).toBe(false);

    expect(reliabilityTier(4, false)).toBe("RelConfirmRequired");
    expect(reliabilityDownrankPermille("RelConfirmRequired")).toBe(850);
    expect(confirmBeforeCommitRequired("RelConfirmRequired")).toBe(true);

    expect(reliabilityTier(5, false)).toBe("RelCoolOff");
    expect(reliabilityDownrankPermille("RelCoolOff")).toBe(0);
    expect(reliabilityTier(reliabilityEffectiveStrikes(5, 1), false)).toBe("RelCoolOff");
    expect(reliabilityTier(reliabilityEffectiveStrikes(5, 2), false)).toBe("RelConfirmRequired");
    expect(reliabilityTier(8, false)).toBe("RelSuspended");

    const now = T0;
    const mkMember = (id: string, extra: Record<string, unknown> = {}) => baseMember(id, {
      age: 29, homeCity: "nyc", joinedAt: now - 40 * DAY,
      prefs: { romanceOptIn: true, categoriesOptIn: ["social", "hobby", "professional", "romance", "help", "growth"], formats: ["one_to_one", "small_group", "event"], ...((extra.prefs as Record<string, unknown>) ?? {}) },
      ...extra,
    });
    const baseMembers = [mkMember("ok"), mkMember("warn"), mkMember("flake"), mkMember("susp"), mkMember("peer")];
    const sharedFacets: Facet[] = ["ok", "warn", "peer"].flatMap(id => [
      { id: `f_${id}_1`, memberId: id, kind: "interest", value: "climbing", tags: ["climbing", "coffee"], confidence: 0.9, provenance: "said", observedAt: now - DAY, scope: "shareable" },
      { id: `f_${id}_2`, memberId: id, kind: "skill", value: "photography", tags: ["photography", "hiking"], confidence: 0.9, provenance: "said", observedAt: now - DAY, scope: "shareable" },
    ]);
    const relMap = {
      ok: { noShows: 1, completedSinceLastNoShow: 0, strikes: 2 },
      warn: { noShows: 1, lateCancels4h: 1, completedSinceLastNoShow: 0, strikes: 4 },
      flake: { noShows: 2, completedSinceLastNoShow: 1, strikes: 5 },
      susp: { noShows: 3, completedSinceLastNoShow: 0, strikes: 8 },
    };

    const wNet = new EngineWorld({ ...emptyInput(now), members: baseMembers, facets: sharedFacets, reliability: relMap }, resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
    expect(memberReliabilityTier(wNet, "ok")).toBe("RelOk");
    expect(memberReliabilityTier(wNet, "warn")).toBe("RelConfirmRequired");
    expect(memberReliabilityTier(wNet, "flake")).toBe("RelCoolOff");
    expect(memberReliabilityTier(wNet, "susp")).toBe("RelSuspended");

    expect(memberReason(wNet, "ok", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe(null);
    expect(memberReason(wNet, "warn", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe(null);
    expect(memberReason(wNet, "flake", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("reliability_holdout");
    expect(memberReason(wNet, "susp", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("reliability_holdout");

    const candBase: Omit<Candidate, "key" | "participants"> = {
      kind: "intro", category: "social", lane: "Friend",
      generator: "intent_match", format: "one_to_one", city: "nyc",
      objective: "coffee", channels: new Set(["sms"]), exploration: false, safetyClass: "low",
      timeSensitive: false, riskText: "", alternates: [],
      roles: { ok: "peer", warn: "peer", peer: "peer" },
      fit: 0.8, benefit: { ok: 0.8, warn: 0.8, peer: 0.8 },
      warm: 0, evidence: {},
    };
    const compOk = computeComponents(wNet, { ...candBase, key: "c1", participants: ["ok", "peer"] });
    const compWarn = computeComponents(wNet, { ...candBase, key: "c2", participants: ["warn", "peer"] });
    expect(compWarn.mutualBenefit).toBeLessThan(compOk.mutualBenefit);

    const friendshipFacets: Facet[] = [
      { id: "f_flake_v", memberId: "flake", kind: "fact", value: "verified", tags: ["verify:age:pass", "verify:liveness:pass"], confidence: 1, provenance: "vouched", observedAt: now - DAY, scope: "matchable" },
    ];
    const wFriendship = new EngineWorld({ ...emptyInput(now), members: baseMembers, facets: friendshipFacets, reliability: relMap }, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    expect(memberReason(wFriendship, "flake", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("reliability_holdout");

    const lovePack = makeLovePack();
    const wLove = new EngineWorld({ ...emptyInput(now), members: baseMembers, reliability: relMap }, resolveConfig(LOVE_ENGINE_CONFIG), localEmbed, lovePack);
    expect(memberReason(wLove, "flake", { lane: "Love", category: "romance", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("reliability_holdout");

    const careerFacets: Facet[] = [
      { id: "f_flake_p", memberId: "flake", kind: "skill", value: "eng", tags: ["career:entity:candidate", "career:family:engineering", "career:seniority:3", "career:pay_floor:150", "career:mode:hybrid"], confidence: 1, provenance: "said", observedAt: now - DAY, scope: "shareable" },
    ];
    const careerIntents = [
      { id: "i_flake_p", memberId: "flake", objective: "engineering role", category: "professional" as const, details: "career:search", horizonDays: 30, status: "active" as const, createdAt: now - DAY },
    ];
    const wCareer = new EngineWorld({ ...emptyInput(now), members: baseMembers, facets: careerFacets, intents: careerIntents, reliability: relMap }, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
    expect(memberReason(wCareer, "flake", { lane: "Hire", category: "professional", role: "seeker", format: "one_to_one", timeSensitive: false })).toBe("reliability_holdout");
  });

  await pgPart(b);
}

// ======================================================================== Postgres
async function pgPart(b: Block): Promise<void> {
  const { pgAvailable } = await import("../../apps/observatory/test/pg.ts");
  let url: string | undefined;
  if (pgAvailable) {
    try { url = await (await import("../../packages/platform/test/pg.ts")).migratedDb("simsafety"); } catch (e) { b.track("Postgres scenarios: skipped (the dev Postgres did not start)", false, (e as Error).message.split("\n")[0]); return; }
  } else { b.track("Postgres scenarios: skipped (no Postgres on this machine)", false); return; }
  const { NetworkService } = await import("../../packages/network/service/service.ts");
  const { SimClock } = await import("../../packages/core/src/clock.ts");
  const clock = new SimClock(T0);
  const storage = new MemoryStorage();
  const ai = new FakeWorkersAI();
  const fetched: string[] = [];
  let otpSent = 0;
  const CONSOLE = "console-token-sim-0123456789abcdef", REVIEWER = "reviewer-token-sim-0123456789abcdef";
  const svc = new NetworkService({
    url, clock, env: { PLATFORM_ENV: "dev" }, networks: [{ id: "ntwrk:nyc" }, { id: "love:nyc" }], notify: false, log: () => {},
    tokens: `admin@*:${CONSOLE},reviewer@love:${REVIEWER}`, consoleToken: CONSOLE,
    photoStorage: storage, photoRater: withRetry(ai.rater(), { sleep: async () => {} }),
    fetchMedia: async u => { fetched.push(u); return jpegWithExif(); },
    publicApi: { otp: { name: "fake", send: async () => { otpSent++; return { code: "123456" }; } } },
  });
  try {
    await svc.start();
    const love = svc.runtimeFor("love")!;
    let n = 0;
    const text = (from: string, body: string, media: string[] = []) => {
      clock.advance(60_000);
      return svc.inbound({ kind: "message", channel: "imessage", messageId: `sim${++n}`, from, to: null, chatId: from, isGroup: false, text: body, mediaUrls: media, transport: "imessage", receivedAt: clock.now() } as never);
    };
    const personOf = async (e164: string) => (await svc.accounts.personFor(e164))?.id;
    const photoRows = async (personId: string | undefined) => personId ? (await svc.sql`select count(*)::int as n from platform.photos where person_id = ${personId}::uuid`)[0].n as number : 0;
    const ratingRows = async (memberId: string) => (await love.scoped(tx => tx`select tags, privacy_scope from network.facets where app_id = 'love' and member_id = ${memberId} and id = ${`${memberId}:appearance`}`)) as any[];
    const staff = (path: string, token: string, body?: unknown) => svc.fetch(new Request(`http://staff/apps/love${path}`, {
      method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "x-network-staff-id": "pat@example.com", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const A = PHONE(1), M = PHONE(2), B = PHONE(3);

    await b.run("pg: a member aged 16 joins love by text and sends a photo: 0 photo rows, never fetched, 0 rater calls", async () => {
      await text(M, "love");
      expect(await text(M, "Kim 16")).toBe("joined");
      await text(M, "", ["https://media.test/m1.jpg"]);
      expect(await photoRows(await personOf(M))).toBe(0);
      expect([fetched.length, ai.calls, storage.puts]).toEqual([0, 0, 0]);
    });

    await b.run("pg: an adult's photo by text: consent asked once, then stored and rated once with appearanceFacet (agent_private); stating 17 deletes photos and rating", async () => {
      await text(A, "love");
      expect(await text(A, "Sam, 29")).toBe("joined");
      await text(A, "", ["https://media.test/a1.jpg"]);
      expect([await photoRows(await personOf(A)), fetched.length]).toEqual([0, 0]);
      expect(await text(A, "YES PHOTOS")).toBe("handled");
      await text(A, "", ["https://media.test/a2.jpg"]);
      const pid = await personOf(A);
      const memberId = (await svc.people.getMembership(pid!, "love"))!.memberId;
      expect([await photoRows(pid), fetched.length, ai.calls]).toEqual([1, 1, 1]);
      const [f] = await ratingRows(memberId);
      expect(f?.privacy_scope).toBe("agent_private");
      expect((f?.tags as string[]).some(t => t.startsWith("appearance:overall="))).toBe(true);
      await text(A, "I'm 17 actually");
      expect([await photoRows(pid), (await ratingRows(memberId)).length, storage.objects.size]).toEqual([0, 0, 0]);
    });

    let bPerson: string | undefined, bMember: string | undefined;
    await b.run("pg: staff hold then ban through the staff API with the console token: the audit actor is the signed-in person; the rating goes", async () => {
      await text(B, "love");
      expect(await text(B, "Alex, 31")).toBe("joined");
      await text(B, "", ["https://media.test/b0.jpg"]); await text(B, "yes photos"); await text(B, "", ["https://media.test/b1.jpg"]);
      bPerson = await personOf(B); bMember = (await svc.people.getMembership(bPerson!, "love"))!.memberId;
      expect((await ratingRows(bMember)).length).toBe(1);
      const hold = await staff("/safety/hold", CONSOLE, { memberId: bMember, note: "held after a report" });
      expect(hold.status).toBe(200);
      const ban = await staff("/safety/ban", CONSOLE, { memberId: bMember, by: "person", note: "banned after review" });
      expect(ban.status).toBe(200);
      const actors = (await svc.sql`select distinct actor from network.staff_audit where target_id = ${bMember}`).map((r: any) => r.actor);
      expect(actors).toEqual(["pat@example.com"]);
      expect((await svc.sql`select count(*)::int as n from platform.bans where person_id = ${bPerson}::uuid`)[0].n).toBeGreaterThanOrEqual(1);
      expect((await ratingRows(bMember)).length).toBe(0);
    });

    await b.run("pg: the banned person cannot rejoin by any path (text to love or The Network, after leave, after delete everything, web, MCP) and gets no send", async () => {
      expect(bPerson).toBeTruthy();
      const before = fetched.length;
      await text(B, "", ["https://media.test/b2.jpg"]);
      expect(fetched.length).toBe(before);
      expect(await text(B, "leave slop.date")).toBe("left");
      expect(await text(B, "love")).toBe("held");
      expect(await text(B, "Alex, 31")).toBe("held");
      expect(await text(B, "hi there")).toBe("held");
      const who = { e164: B, personId: bPerson! };
      expect(await svc.accounts.join(APPS.love, who, { firstName: "Alex", age: 31, consent: { sms: true, version: APPS.love.consent.version } })).toEqual({ ok: false, error: "review" });
      const hooks = platformHooks({ store: svc.people, otp: svc.publicApi.otp, accounts: svc.accounts, sessions: svc.publicApi.sessions, app: id => APPS[id as AppId] });
      expect(await hooks.startOtp("love", B, "203.0.113.9")).toEqual({ ok: true });
      expect(otpSent).toBe(0);
      expect(await hooks.login(B)).toBe("held");
      expect(await svc.submitProfile(bPerson!, "love", B, "I'm Alex, 31, in Brooklyn")).toBe("not_member");
      await svc.accounts.deleteAll(who);
      expect(await text(B, "love")).toBe("held");
      expect(await text(B, "Alex, 31")).toBe("held");
      expect((await svc.accounts.canJoin(APPS.love, { e164: B, personId: (await personOf(B)) ?? null })).canJoin).toBe(false);
      const live = (await svc.people.memberships(bPerson!)).filter(m => m.state === "active");
      expect(live).toEqual([]);
      const refused = await svc.consentRefused(love, [{ id: "s1", memberId: bMember as MemberId, to: B, body: "hello", kind: "transactional", proactive: false, system: false, ts: clock.now() }]);
      expect([...refused]).toEqual(["s1"]);
    });

    await b.run("pg: X-Network-Staff-Id from a token other than the console's is ignored: the token is the reviewer of record", async () => {
      await staff("/review/opp_none", REVIEWER, { decision: "approve", revision: 0 });
      await staff("/review/opp_none2", CONSOLE, { decision: "approve", revision: 0 });
      const rows = await svc.sql`select target_id, actor from network.staff_audit where action = 'review' and target_id in ('opp_none', 'opp_none2') and detail->>'phase' = 'requested' order by target_id`;
      expect(rows.map((r: any) => [r.target_id, r.actor === "pat@example.com"])).toEqual([["opp_none", false], ["opp_none2", true]]);
    });

    await b.run("pg: the weekly bias monitor stores a report per love network and the staff API serves it (aggregates only)", async () => {
      const r = await svc.weeklyBias(love, true);
      expect(r?.network).toBe("love:nyc");
      expect(await svc.weeklyBias(love)).toBeUndefined(); // not again within the week
      const res = await staff("/bias", CONSOLE);
      const j = await res.json() as { ok: boolean; reports: { network: string; report: { groups: Record<string, unknown> } }[] };
      expect([res.status, j.ok, j.reports.length]).toEqual([200, true, 1]);
      expect(JSON.stringify(j)).not.toMatch(/love_[0-9a-f-]{8}/);
    });

    await b.run("pg: creep_cross_app_quarantine — banned photo SHA-256 refuses re-upload by another account and safety quarantine propagates across apps", async () => {
      expect(bPerson).toBeTruthy();
      const [bannedHashes] = await svc.sql`select count(*)::int as n from platform.banned_media_hashes where person_id = ${bPerson!}`;
      expect(bannedHashes.n).toBeGreaterThanOrEqual(1);
      const C = PHONE(9);
      await text(C, "love");
      expect(await text(C, "Taylor, 30")).toBe("joined");
      await text(C, "", ["https://media.test/c0.jpg"]);
      await text(C, "yes photos");
      const cPerson = (await personOf(C))!;
      const upRefused = await svc.photos.upload(cPerson, "love", jpegWithExif(), PHOTO_CONSENT.version);
      expect(upRefused).toEqual({ ok: false, reason: "banned" });

      const loveMemberId = (await svc.people.getMembership(cPerson, "love"))!.memberId;
      await svc.accounts.recordSafetyQuarantine(cPerson, "cross_app_test", "friendship", "rep-x", clock.now());
      const snapRestricted = await loadSnapshot(svc.sql, clock.now(), { app: "love" });
      const mRest = snapRestricted.members.find(m => m.id === loveMemberId) as (Member & { accountStatus?: string }) | undefined;
      expect(mRest?.accountStatus).toBe("restricted");
      await svc.accounts.clearSafetyQuarantine(cPerson, clock.now() + 1000);
      const snapCleared = await loadSnapshot(svc.sql, clock.now() + 1000, { app: "love" });
      const mClear = snapCleared.members.find(m => m.id === loveMemberId) as (Member & { accountStatus?: string }) | undefined;
      expect(mClear?.accountStatus).toBe("active");
    });
  } finally {
    await svc.close().catch(() => {});
    const { dropDb } = await import("../../packages/platform/test/pg.ts");
    await dropDb(url!);
  }
}
