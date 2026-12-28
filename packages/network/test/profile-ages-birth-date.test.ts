import { describe, expect, test } from "vitest";
import { Accounts } from "@thenetwork/platform/accounts";
import { APPS, type AppId, type AppInfo } from "@thenetwork/platform/apps";
import { MemoryPeopleStore } from "@thenetwork/platform/store";
import { earliestDayKeyOf } from "../../core/src/birth-date.ts";
import { profileAgesFromText } from "../service/service.ts";

const NOW_MS = Date.UTC(2026, 9, 8, 15);
const DAY_KEY = earliestDayKeyOf(NOW_MS);

describe("profileAgesFromText", () => {
  test("reads explicit birth dates and conflicting minor birth years alongside typed ages", () => {
    expect(profileAgesFromText("My birthday is May 5, 2015 and I love drawing.", DAY_KEY, [25])).toContain(11);
    expect(profileAgesFromText("I was born in 2015. I love drawing.", DAY_KEY, [25])).toContain(10);
    expect(profileAgesFromText("My birthday is May 5, 2011. Into climbing.", DAY_KEY, [25])).toContain(15);
    expect(profileAgesFromText("I was born in 2011. Into climbing.", DAY_KEY, [25])).toContain(14);
    expect(profileAgesFromText("I was born in 2008. Into climbing.", DAY_KEY, [25])).toContain(17);
    expect(profileAgesFromText("My birthday is May 5, 2005. Into running.", DAY_KEY, [25])).toContain(21);
  });

  test("does not downgrade an already-matching age, adult birth year, or third-person/event year", () => {
    expect(profileAgesFromText("I was born in 2008. Into climbing.", DAY_KEY, [18])).toEqual([]);
    expect(profileAgesFromText("I was born in 2005. Into running.", DAY_KEY, [25])).toEqual([]);
    expect(profileAgesFromText("I'm 18. I was born in 2008.", DAY_KEY, [25])).toEqual([]);
    expect(profileAgesFromText("I'm 18 years old and I was born in 2008.", DAY_KEY, [25])).toEqual([18]);
    expect(profileAgesFromText("My birthday is May 5, 2011. I was born in 2011.", DAY_KEY, [25])).toEqual([15]);
    expect(profileAgesFromText("My son was born in 2015 and I moved here in 2011.", DAY_KEY, [29])).toEqual([]);
  });
});

describe("Accounts.join signup profile birth date and birth year enforcement", () => {
  function setup() {
    const appsMap: Record<AppId, AppInfo> = {
      ...APPS,
      love: { ...APPS.love, minJoinAge: 18 },
      career: { ...APPS.career, minJoinAge: 18 },
    };
    const store = new MemoryPeopleStore();
    const joined: { app: AppId; age: number; isAdultVerified: boolean }[] = [];
    const accounts = new Accounts(store, {
      hashKey: "test-hash-key-32-bytes-long-0000",
      now: () => NOW_MS,
      apps: id => appsMap[id],
      hooks: {
        profileAges: (text, known) => profileAgesFromText(text, DAY_KEY, known),
        onJoin: ctx => { joined.push({ app: ctx.app.id, age: ctx.age, isAdultVerified: ctx.isAdultVerified }); },
      },
    });
    const tryJoin = (
      phone: string,
      appId: AppId,
      input: { age?: number; birthDate?: number; about: string },
    ) => accounts.join(appsMap[appId], { e164: phone, personId: null }, {
      firstName: "Mo",
      homeCity: "nyc",
      consent: { sms: true, wording: appsMap[appId].consent.text },
      ...input,
    });
    return { accounts, joined, tryJoin };
  }

  test("refuses under-13 birth date or birth year in about before storing person or membership", async () => {
    const { accounts, joined, tryJoin } = setup();

    const byDate = await tryJoin("+12125550101", "friendship", { age: 25, about: "My birthday is May 5, 2015 and I love drawing." });
    expect(byDate).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550101")).toBe(11);
    expect(await accounts.personFor("+12125550101")).toBeUndefined();

    const byYear = await tryJoin("+12125550102", "friendship", { age: 25, about: "I was born in 2015. I love drawing." });
    expect(byYear).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550102")).toBe(10);
    expect(await accounts.personFor("+12125550102")).toBeUndefined();

    const withBrowserBirth = await tryJoin("+12125550103", "friendship", { birthDate: 19970501, about: "My birthday is May 5, 2015." });
    expect(withBrowserBirth).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550103")).toBe(11);
    expect(await accounts.personFor("+12125550103")).toBeUndefined();

    expect(joined).toEqual([]);
  });

  test("refuses minor birth date or birth year on 18+ apps and records teen age on 13+ apps", async () => {
    const { accounts, joined, tryJoin } = setup();

    const loveByDate = await tryJoin("+12125550104", "love", { age: 25, about: "My birthday is May 5, 2011. Into climbing." });
    expect(loveByDate).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550104")).toBe(15);

    const loveByYear = await tryJoin("+12125550105", "love", { age: 25, about: "I was born in 2011. Into climbing." });
    expect(loveByYear).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550105")).toBe(14);

    const loveAmbiguous = await tryJoin("+12125550106", "love", { age: 25, about: "I was born in 2008. Into climbing." });
    expect(loveAmbiguous).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550106")).toBe(17);

    const careerByBrowserBirth = await tryJoin("+12125550107", "career", { birthDate: 19970501, about: "I was born in 2011. Looking for work." });
    expect(careerByBrowserBirth).toEqual({ ok: false, error: "under_age" });
    expect(await accounts.lowestAge("+12125550107")).toBe(14);

    const teenFriendship = await tryJoin("+12125550108", "friendship", { age: 25, about: "I was born in 2011. Into climbing." });
    expect(teenFriendship.ok).toBe(true);
    expect(joined).toEqual([{ app: "friendship", age: 14, isAdultVerified: false }]);
  });

  test("preserves genuine 18-year-old whose typed age or prior record matches the stated birth year", async () => {
    const { joined, tryJoin } = setup();

    const first = await tryJoin("+12125550109", "love", { birthDate: 20080501, about: "I was born in 2008. Into climbing." });
    expect(first.ok).toBe(true);

    const second = await tryJoin("+12125550109", "career", { age: 20, about: "I was born in 2008." });
    expect(second.ok).toBe(true);

    expect(joined).toEqual([
      { app: "love", age: 18, isAdultVerified: true },
      { app: "career", age: 18, isAdultVerified: true },
    ]);
  });

  test("does not raise recorded age above an entered minor browser birth date and honors explicit age matching birth year", async () => {
    const { accounts, joined, tryJoin } = setup();

    const minor = await tryJoin("+12125550110", "friendship", {
      birthDate: 20090501,
      about: "My birthday is May 5, 2005. Into running.",
    });
    expect(minor.ok).toBe(true);
    expect(await accounts.lowestAge("+12125550110", await accounts.personFor("+12125550110"))).toBe(17);
    expect(joined).toEqual([{ app: "friendship", age: 17, isAdultVerified: false }]);

    const adultStatedInText = await tryJoin("+12125550111", "love", {
      age: 25,
      about: "I'm 18 years old and I was born in 2008.",
    });
    expect(adultStatedInText.ok).toBe(true);
    expect(await accounts.lowestAge("+12125550111", await accounts.personFor("+12125550111"))).toBe(18);
    expect(joined[1]).toEqual({ app: "love", age: 18, isAdultVerified: true });
  });
});
