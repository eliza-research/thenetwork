import { describe, expect, test } from "vitest";
import { publicAppId, fromLocal, MINUTE, seedVenuesForCity, SimClock, timeZoneOf, type VenueRecord } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini } from "./mini.ts";

function world(): Mini {
  const w = new Mini([], { city: "sf", engine: { cities: ["sf"] } });
  w.members.push({
    id: "a1",
    name: "Ana",
    homeCity: "sf",
    state: "normal",
    joinedAt: w.clock.now(),
    age: 30,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby", "professional", "events", "growth", "help"],
      quietHours: [22, 8],
      romanceOptIn: false,
      formats: ["one_to_one", "small_group", "event"],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  });
  w.presence.push({ memberId: "a1", city: "sf", type: "home", areas: ["Mission"] });
  return w;
}

describe("allergy change and the profile red-line display", () => {
  test("a negated allergy statement does not record severe_allergen, while a direct retraction clears it", async () => {
    const clean = world();
    await clean.say("a1", "hi!");
    await clean.say("a1", "I'm not allergic to peanuts");
    expect(clean.net.memberRedLines("a1")).not.toContain("severe_allergen");

    const w = world();
    await w.say("a1", "hi!");
    await w.say("a1", "I have a peanut allergy");
    expect(w.net.memberRedLines("a1")).toContain("severe_allergen");
    await w.say("a1", "Actually, I'm not allergic to peanuts anymore. I have no food allergies.");
    expect(w.net.memberRedLines("a1")).not.toContain("severe_allergen");
  });

  test("past tense, conditionals, exceptions, named-food negations, and third-person statements keep severe_allergen", async () => {
    for (const [text, kept] of [
      ["My brother is not allergic to peanuts", true],
      ["I'm not allergic to shellfish", true],
      ["Zoe has no allergies", true],
      ["I had no allergies as a kid", true],
      ["I had no allergies until last year", true],
      ["I wish I had no allergies", true],
      ["I have no allergies, I wish", true],
      ["I have no allergies, hypothetically", true],
      ["If I have no allergies, I'm fine", true],
      ["I have no food allergies, except tree nuts", true],
      ["I have no allergies, besides shellfish", true],
      ["I have no allergies, other than sesame", true],
      ["I have no allergies, unless you count peanuts", true],
      ["I have no allergies. Just kidding.", true],
      ["Zoe has no allergies. I have no allergies.", true],
      ["I don't have a peanut allergy anymore", true],
      ["I don't have an allergy to peanuts anymore", true],
      ["I'm not allergic to anything, except peanuts", true],
      ["Zoe is not allergic to anything", true],
      ["I no longer have allergies, except tree nuts", true],
      ["I have no allergies", false],
      ["I don't have any allergies anymore", false],
      ["I no longer have allergies", false],
      ["I don't have an allergy anymore", false],
      ["I no longer have an allergy", false],
      ["I'm not allergic to anything", false],
      ["I don't have any allergies or dietary restrictions", false],
      ["I no longer have allergies or dietary restrictions", false],
      ["I have no allergies and no dietary restrictions", false],
      ["I don't have any allergies and no dietary restrictions", false],
      ["I no longer have allergies and no dietary restrictions", false],
    ] as const) {
      const w = world();
      await w.say("a1", "hi!");
      await w.say("a1", "I have a peanut allergy");
      expect(w.net.memberRedLines("a1")).toContain("severe_allergen");
      await w.say("a1", text);
      if (kept) expect(w.net.memberRedLines("a1"), text).toContain("severe_allergen");
      else expect(w.net.memberRedLines("a1"), text).not.toContain("severe_allergen");
    }
  });
});

describe("dietary red-line addition by an active member", () => {
  const sfDay = fromLocal(2026, 11, 18, 14, timeZoneOf("sf"));
  const noVegetarianVenue: VenueRecord = {
    ...seedVenuesForCity("sf")[0]!,
    id: "test-no-vegetarian",
    name: "Test No Vegetarian",
    servesVegetarian: false,
  };
  const vegetarianVenue: VenueRecord = {
    ...noVegetarianVenue,
    id: "test-vegetarian",
    name: "Test Vegetarian",
    servesVegetarian: true,
  };

  test("a direct vegetarian statement after onboarding is stored and excludes venues without vegetarian options", async () => {
    const w = world();
    await w.onboard("a1");
    expect(w.net.memberRedLines("a1")).not.toContain("vegetarian");
    expect(w.net.venuePassesRedLines(noVegetarianVenue, ["a1"], sfDay)).toBe(true);

    await w.say("a1", "I'm vegetarian now");
    expect(w.net.memberRedLines("a1")).toContain("vegetarian");
    expect(w.net.venuePassesRedLines(noVegetarianVenue, ["a1"], sfDay)).toBe(false);
    expect(w.net.venuePassesRedLines(vegetarianVenue, ["a1"], sfDay)).toBe(true);
  });

  test("third-person, question, and negated vegetarian statements are not stored", async () => {
    for (const text of [
      "My brother is vegetarian",
      "Is there a vegetarian place near me?",
      "I'm not vegetarian",
      "I love that vegetarian place",
      "Alex is vegetarian, I love steak",
    ]) {
      const w = world();
      await w.onboard("a1");
      await w.say("a1", text);
      expect(w.net.memberRedLines("a1"), text).not.toContain("vegetarian");
      expect(w.net.venuePassesRedLines(noVegetarianVenue, ["a1"], sfDay), text).toBe(true);
    }
  });
});

test.skipIf(!pgAvailable)("profile saves and regular chat retractions keep non-allergy red lines and guard past/except statements", async () => {
  const url = await migratedDb("red_line_allergy_change");
  const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
  const phone = "+12125550181";
  const secret = "synthetic-red-line-allergy-change-fixture";
  let service: NetworkService | undefined;
  let turnCount = 0;
  const say = async (text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = { app: publicAppId("friendship"), text, from: phone, messageId: `redline-${++turnCount}`, channel: "blooio", transport: "imessage", receivedAt: clock.now(), to: null };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    return service!.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
  };
  try {
    service = new NetworkService({
      url, clock, log: () => {}, photoStorage: null, adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    });
    await service.start();
    for (const message of ["friends.help", "Ari, 29", "I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
      expect((await say(message)).status).toBe(200);
    }
    const person = (await service.accounts.personFor(phone))!;
    expect(await service.submitProfile(person.id, "friendship", phone, "I have a peanut allergy")).toBe("accepted");
    expect((await service.people.getMembership(person.id, "friendship"))?.profile.redLines).toContain("severe_allergen");
    expect(await service.submitProfile(person.id, "friendship", phone, "I'm vegan and I have no food allergies")).toBe("accepted");
    expect((await service.people.getMembership(person.id, "friendship"))?.profile.redLines).toEqual(["vegan"]);
    expect(await service.memberRedLines(person.id, "friendship", phone)).toEqual(["vegan"]);

    expect(await service.submitProfile(person.id, "friendship", phone, "I have a peanut allergy")).toBe("accepted");
    expect(await service.memberRedLines(person.id, "friendship", phone)).toEqual(["severe_allergen", "vegan"]);
    expect((await say("I had no allergies as a kid")).status).toBe(200);
    expect(await service.memberRedLines(person.id, "friendship", phone)).toEqual(["severe_allergen", "vegan"]);
    expect((await say("I have no food allergies, except tree nuts")).status).toBe(200);
    expect(await service.memberRedLines(person.id, "friendship", phone)).toEqual(["severe_allergen", "vegan"]);
    expect((await say("I have no food allergies")).status).toBe(200);
    expect((await service.people.getMembership(person.id, "friendship"))?.profile.redLines).toEqual(["vegan"]);
    expect(await service.memberRedLines(person.id, "friendship", phone)).toEqual(["vegan"]);
  } finally {
    await service?.close();
    await dropDb(url);
  }
}, 120_000);
