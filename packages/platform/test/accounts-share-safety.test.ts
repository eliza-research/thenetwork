import { describe, expect, test } from "vitest";
import { Accounts } from "../src/accounts.ts";
import { APPS } from "../src/apps.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("Accounts.share safety, identity binding, hold, and review checks", () => {
  test("refuses cross-app share grants for mismatched personId, held phone, quarantined person, or membership under review", async () => {
    const now = Date.UTC(2026, 9, 10, 12);
    const store = new MemoryPeopleStore();
    const accounts = new Accounts(store, { hashKey: "test-key", now: () => now, apps: id => APPS[id] });

    const phone = "+12125550831";
    const person = await accounts.createPerson(phone, "otp_sms", 28);
    await store.putMembership({
      app: "love",
      personId: person.id,
      memberId: "love_m1",
      state: "active",
      review: null,
      firstName: "A",
      profile: {},
      joinedAt: now,
      leftAt: null,
    });
    await store.putMembership({
      app: "friendship",
      personId: person.id,
      memberId: "friendship_m1",
      state: "active",
      review: null,
      firstName: "A",
      profile: {},
      joinedAt: now,
      leftAt: null,
    });

    // 1. Mismatched session personId refused.
    expect(await accounts.share(APPS.friendship, { e164: phone, personId: "different-person-id" }, "love", ["interests"])).toBe(false);

    // 2. Held phone refused.
    await store.setPhoneHold(phone, "recycled_number", now);
    expect(await accounts.share(APPS.friendship, { e164: phone, personId: person.id }, "love", ["interests"])).toBe(false);
    await store.setPhoneHold(phone, null, now + 1000);

    // 3. Active safety quarantine refused.
    await accounts.recordSafetyQuarantine(person.id, "urgent_report:harassment", "love", null, now + 2000);
    expect(await accounts.share(APPS.friendship, { e164: phone, personId: person.id }, "love", ["interests"])).toBe(false);
    await accounts.clearSafetyQuarantine(person.id, now + 3000);

    // 4. Membership under review refused.
    await store.putMembership({
      app: "love",
      personId: person.id,
      memberId: "love_m1",
      state: "active",
      review: "recycled_number",
      firstName: "A",
      profile: {},
      joinedAt: now,
      leftAt: null,
    });
    expect(await accounts.share(APPS.friendship, { e164: phone, personId: person.id }, "love", ["interests"])).toBe(false);

    // 5. Clean active member succeeds.
    await store.putMembership({
      app: "love",
      personId: person.id,
      memberId: "love_m1",
      state: "active",
      review: null,
      firstName: "A",
      profile: {},
      joinedAt: now,
      leftAt: null,
    });
    expect(await accounts.share(APPS.friendship, { e164: phone, personId: person.id }, "love", ["interests"])).toBe(true);
  });
});
