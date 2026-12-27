import { describe, expect, test } from "vitest";
import { Accounts } from "../src/accounts.ts";
import { APPS } from "../src/apps.ts";
import { MemoryPeopleStore } from "../src/store.ts";

const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);
const E164 = "+12125550199";
const HASH_KEY = "test-hash-key-at-least-32-bytes-long-0001";

function dayKeyForAge(ageYears: number, nowMs: number): number {
  const d = new Date(nowMs);
  return (d.getUTCFullYear() - ageYears) * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

async function setup(initialAge = 25) {
  const store = new MemoryPeopleStore();
  const lowered: Array<{ personId: string; age: number }> = [];
  const accounts = new Accounts(store, {
    hashKey: HASH_KEY,
    now: () => NOW,
    apps: id => APPS[id],
    hooks: { onAgeLowered: ctx => { lowered.push(ctx); } },
  });
  const joined = await accounts.join(
    APPS.love,
    { e164: E164, personId: null },
    { firstName: "Ari", age: initialAge, consent: { sms: true, wording: APPS.love.consent.text } },
  );
  if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
  const personId = joined.membership.personId;
  const phoneHash = accounts.phoneHash(E164);
  lowered.length = 0;
  return { store, accounts, personId, phoneHash, lowered };
}

describe("Accounts.projectRecordedAge uses effectiveAgeAt", () => {
  test("revokes love/career and emits age 16 when signup_eligibility caps a person with adult lowestAge", async () => {
    const { store, accounts, personId, phoneHash, lowered } = await setup(25);
    const eligibleAt = NOW + 365 * 86_400_000;
    const m = (await store.getMembership(personId, "love"))!;
    await store.saveSignupAge(m, E164, phoneHash, { initialMinorAge: 16, eligibleAt }, NOW);
    await store.setMemberDomain({
      personId,
      domain: "career",
      enabled: true,
      originBrand: "love",
      source: "onboarding",
      at: NOW,
    });
    await accounts.projectRecordedAge({ personId, phoneHash });
    expect(lowered).toEqual([{ personId, age: 16 }]);
    const domains = await store.listMemberDomains(personId);
    expect(domains.find(d => d.domain === "love")?.enabled).toBe(false);
    expect(domains.find(d => d.domain === "career")?.enabled).toBe(false);
  });

  test("revokes love/career and emits age 16 when phone age_floor is 16 despite adult person.lowestAge", async () => {
    const { store, accounts, personId, phoneHash, lowered } = await setup(25);
    await store.recordAgeReading(null, phoneHash, { kind: "age", age: 16 }, NOW);
    await accounts.projectRecordedAge({ personId, phoneHash });
    expect(lowered).toEqual([{ personId, age: 16 }]);
    const domains = await store.listMemberDomains(personId);
    expect(domains.find(d => d.domain === "love")?.enabled).toBe(false);
  });

  test("revokes love/career and emits age 16 when birth readings indicate 16 while person.lowestAge is null", async () => {
    const { store, accounts, personId, phoneHash, lowered } = await setup(25);
    const birthKey = dayKeyForAge(16, NOW);
    const person = (await store.getPerson(personId))!;
    person.lowestAge = null;
    person.birth = {
      readings: { lower: birthKey - 1, upper: birthKey, youngest: birthKey },
      birthDate: birthKey,
      firstExact: true,
    };
    await accounts.projectRecordedAge({ personId, phoneHash });
    expect(lowered).toEqual([{ personId, age: 16 }]);
    const domains = await store.listMemberDomains(personId);
    expect(domains.find(d => d.domain === "love")?.enabled).toBe(false);
  });

  test("skips revocation and hook when person is deleted", async () => {
    const { store, accounts, personId, phoneHash, lowered } = await setup(25);
    const p = (await store.getPerson(personId))!;
    p.deletedAt = NOW;
    await store.recordAgeReading(null, phoneHash, { kind: "age", age: 16 }, NOW);
    await accounts.projectRecordedAge({ personId, phoneHash });
    expect(lowered).toEqual([]);
  });

  test("keeps adult domains enabled and emits 25 for a consistent adult", async () => {
    const { store, accounts, personId, phoneHash, lowered } = await setup(25);
    await accounts.projectRecordedAge({ personId, phoneHash });
    expect(lowered).toEqual([{ personId, age: 25 }]);
    const domains = await store.listMemberDomains(personId);
    expect(domains.find(d => d.domain === "love")?.enabled).toBe(true);
  });
});
