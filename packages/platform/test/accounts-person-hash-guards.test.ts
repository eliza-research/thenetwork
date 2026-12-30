import { describe, expect, test } from "vitest";
import { Accounts } from "../src/accounts.ts";
import { APPS } from "../src/apps.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("Accounts person-hash guards without e164 and boundary signal phone-change key", () => {
  test("setWorkModes and updateDomains enforce phone-hash bans and suppression when called without e164", async () => {
    const now = Date.UTC(2026, 9, 10, 12);
    const store = new MemoryPeopleStore();
    const accounts = new Accounts(store, { hashKey: "test-key", now: () => now, apps: id => APPS[id] });

    const phone = "+12125550811";
    const person = await accounts.createPerson(phone, "otp_sms", 30);
    const phoneHash = accounts.phoneHash(phone);

    // Ban by phoneHash only (scope: "phone", personId: null).
    await store.ban({
      id: "ban-phone-1",
      phoneHash,
      personId: null,
      scope: "phone",
      reason: "abuse",
      reportId: null,
      bannedBy: "staff",
      at: now,
    });

    const workRes = await accounts.setWorkModes(person.id, { jobsSeeking: true });
    expect(workRes).toEqual({ ok: false, error: "unauthorized" });

    const domainRes = await accounts.updateDomains({
      personId: person.id,
      originBrand: "ntwrk",
      source: "api",
      enable: ["career"],
      disable: [],
    });
    expect(domainRes.blocked).toContainEqual(expect.objectContaining({ domain: "career" }));
    expect(domainRes.enabledDomains).not.toContain("career");

    // Second person: suppressed phone hash without e164 must also be blocked in updateDomains.
    const phone2 = "+12125550812";
    const person2 = await accounts.createPerson(phone2, "otp_sms", 30);
    const phoneHash2 = accounts.phoneHash(phone2);
    await store.suppress(phoneHash2, "forget", now);

    const suppressedRes = await accounts.updateDomains({
      personId: person2.id,
      originBrand: "ntwrk",
      source: "api",
      enable: ["career"],
      disable: [],
    });
    expect(suppressedRes.enabledDomains).not.toContain("career");
    expect(suppressedRes.blocked.length).toBeGreaterThan(0);
  });

  test("confirmNumberChange rekeys memBoundarySignals with pipe delimiter so repeat signals deduplicate", async () => {
    const now = Date.UTC(2026, 9, 10, 12);
    const store = new MemoryPeopleStore();
    const accounts = new Accounts(store, { hashKey: "test-key", now: () => now, apps: id => APPS[id] });

    const oldPhone = "+12125550821";
    const newPhone = "+12125550822";
    const person = await accounts.createPerson(oldPhone, "otp_sms", 29);
    const oldHash = accounts.phoneHash(oldPhone);
    const newHash = accounts.phoneHash(newPhone);

    await accounts.recordBoundarySignal({
      subjectPersonId: person.id,
      subjectPhoneHash: oldHash,
      reporterHash: "rep_1",
      appId: "love",
      kind: "post_meet_block",
      at: now,
    });

    const who = { e164: oldPhone, personId: person.id };
    const started = await accounts.startNumberChange(APPS.love, who, newPhone, true, async () => true);
    expect(started).toEqual({ ok: true });
    const confirmed = await accounts.confirmNumberChange(who, async () => true);
    expect(confirmed).toMatchObject({ ok: true, e164: newPhone, personId: person.id });

    // Record the exact same boundary signal on the new phone hash; it must deduplicate to 1 entry.
    await accounts.recordBoundarySignal({
      subjectPersonId: person.id,
      subjectPhoneHash: newHash,
      reporterHash: "rep_1",
      appId: "love",
      kind: "post_meet_block",
      at: now + 5000,
    });

    const signals = await accounts.boundarySignalsForPhone(newHash);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.createdAt).toBe(now + 5000);
  });
});
