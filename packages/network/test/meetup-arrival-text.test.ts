import { describe, expect, test } from "vitest";
import { parseArrivalText, sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("parseArrivalText reads an hour and a half", () => {
  test("late reports keep the half hour", () => {
    expect(parseArrivalText("running an hour and a half late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("running 1 and a half hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("running two and a half hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("I'll be an hour and a half late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("late by an hour and a half")).toEqual({ state: "late", etaMinutes: 90 });
  });

  test("en-route reports keep the half hour", () => {
    expect(parseArrivalText("be there in an hour and a half")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("be there in 2 and a half hours")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("in an hour and a half")).toEqual({ state: "en_route", etaMinutes: 90 });
  });

  test("whole-hour and minute ETAs are unchanged", () => {
    expect(parseArrivalText("running half an hour late")).toEqual({ state: "late", etaMinutes: 30 });
    expect(parseArrivalText("running an hour late")).toEqual({ state: "late", etaMinutes: 60 });
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("in 2 hours")).toEqual({ state: "en_route", etaMinutes: 90 });
  });
});

describe("parseArrivalText reads an hour and a quarter", () => {
  test("late reports keep the quarter hour", () => {
    expect(parseArrivalText("running an hour and a quarter late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("running 1 and a quarter hours late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("running two and a quarter hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("I'll be an hour and a quarter late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("late by an hour and a quarter")).toEqual({ state: "late", etaMinutes: 75 });
  });

  test("en-route reports keep the quarter hour", () => {
    expect(parseArrivalText("be there in an hour and a quarter")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("be there in 2 and a quarter hours")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("I’ll be there in one and a quarter hours!")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("in an hour and a quarter")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("I’m on the way in one and a quarter hours")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("on the way, one and a quarter hours out!")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("on my way! one and a quarter hours out")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("on the way - one and a quarter hours out")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("on the way? one and a quarter hours out")).toBeUndefined();
  });

  test.each([
    "Sorry, I’m on my way in one and a quarter hours",
    "I’m on my way in one and a quarter hours, thanks",
  ])("keeps the ETA in a polite direct report: %s", body => {
    expect(parseArrivalText(body)).toEqual({ state: "en_route", etaMinutes: 75 });
  });

  test.each([
    "Sorry, I’m on my way in one and a quarter hours?",
    "I’m on my way in one and a quarter hours, thanks?",
    "Sorry, she is on the way in one and a quarter hours, thanks",
    "Tell them I’m on my way in one and a quarter hours, thanks",
  ])("does not relay a question, third-party report or request: %s", body => {
    expect(parseArrivalText(body)).toBeUndefined();
  });

  test("spelled-out quarter hours are rewritten", () => {
    expect(parseArrivalText("running ten and a quarter hours late")).toEqual({ state: "late", etaMinutes: 90 });
  });
});

describe("parseArrivalText reads a couple of minutes", () => {
  test("late reports keep the couple as two minutes", () => {
    expect(parseArrivalText("running a couple minutes late")).toEqual({ state: "late", etaMinutes: 2 });
    expect(parseArrivalText("running a couple of minutes late")).toEqual({ state: "late", etaMinutes: 2 });
    expect(parseArrivalText("a couple of minutes late, sorry")).toEqual({ state: "late", etaMinutes: 2 });
    expect(parseArrivalText("I'll be a couple minutes late")).toEqual({ state: "late", etaMinutes: 2 });
    expect(parseArrivalText("late by a couple of minutes")).toEqual({ state: "late", etaMinutes: 2 });
  });

  test("a couple of minutes can be part of a direct en-route update", () => {
    expect(parseArrivalText("I will be there in a couple of minutes, thanks")).toEqual({ state: "en_route", etaMinutes: 2 });
    expect(parseArrivalText("I'm on my way, a couple minutes out")).toEqual({ state: "en_route", etaMinutes: 2 });
    expect(parseArrivalText("Are you on the way in a couple of minutes?")).toBeUndefined();
  });

  test("a couple of hours caps like any stated ETA", () => {
    expect(parseArrivalText("running a couple of hours late")).toEqual({ state: "late", etaMinutes: 90 });
  });
});

describe("sanitizeArrivalCue handles", () => {
  test("strips handles glued to punctuation, not only after whitespace", () => {
    expect(sanitizeArrivalCue("by the door (@john_doe)")).not.toContain("john_doe");
    expect(sanitizeArrivalCue("ig:@john_doe by the bar")).not.toContain("john_doe");
    expect(sanitizeArrivalCue('find me "@john_doe" near the bar')).not.toContain("john_doe");
    expect(sanitizeArrivalCue("(@john-doe) by the entrance")).not.toContain("doe");
    expect(sanitizeArrivalCue("wearing a red jacket @john_doe")).toBe("wearing a red jacket");
  });

  test("strips bare domains, not only scheme/www URLs", () => {
    expect(sanitizeArrivalCue("by the door instagram.com/john_doe")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door linktr.ee/john_doe")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door john.example.com")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door example.co.uk/john")).toBe("by the door");
    expect(sanitizeArrivalCue("(instagram.com/john_doe) by the bar")).toBe("() by the bar");
    for (const link of ["x.com/red", "mastodon.social/red", "t.me?start=red", "example.org#red", "example.com:8443/red"]) {
      expect(parseArrivalText(`I'm here by the door.\n${link}\njacket is in the car.`), link)
        .toEqual({ state: "arrived", spotLandmark: "by the door" });
    }
    expect(sanitizeArrivalCue("by the door harvard.edu/john_doe")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door example.technology/red")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door example.company/john")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door example.museum/x")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door word.completely")).toBe("by the door word.completely");
    expect(sanitizeArrivalCue("meet at 5.30 by the door")).toBe("meet at 5.30 by the door");
    expect(sanitizeArrivalCue("e.g. by the door")).toBe("e.g. by the door");
  });

  test("an arrival relay cannot derive an outfit from a handle (spec/meetupArrival.md)", () => {
    for (const prefix of ["ig:@red", "@.red"]) {
      const text = `I'm here by the door.\n${prefix}\njacket is in the car.`;
      expect(parseArrivalText(text)).toEqual({ state: "arrived", spotLandmark: "by the door" });
    }
    expect(sanitizeArrivalCue("by the door @.example_tag")).toBe("by the door");
    expect(parseArrivalText("I'm here by the door in a red jacket")).toEqual({
      state: "arrived", spotLandmark: "by the door", safeOutfitCue: "red jacket",
    });
  });

  test("keeps non-handle cues intact", () => {
    expect(sanitizeArrivalCue("meet @ 5 by the door")).toBe("meet @ 5 by the door");
    expect(sanitizeArrivalCue("table @5 near the bar")).toBe("table @5 near the bar");
    expect(sanitizeArrivalCue("wearing a red jacket")).toBe("wearing a red jacket");
    expect(sanitizeArrivalCue("email me john@example.com by the door")).not.toContain("john@example.com");
  });

  test("strips accented last names with Unicode word boundaries without carving longer names", () => {
    expect(sanitizeArrivalCue("by the door, José", ["José"])).toBe("by the door,");
    expect(sanitizeArrivalCue("by the bar Öztürk", ["Öztürk"])).toBe("by the bar");
    expect(sanitizeArrivalCue("by the bar öztürk", ["Öztürk"])).toBe("by the bar");
    expect(sanitizeArrivalCue("by the door, Jose\u0301", ["José"])).toBe("by the door,");
    expect(sanitizeArrivalCue("by the door, Ångström", ["Ångström"])).toBe("by the door,");
    expect(sanitizeArrivalCue("by the door Joséson", ["José"])).toBe("by the door Joséson");
    expect(sanitizeArrivalCue("by the bar McÖztürk", ["Öztürk"])).toBe("by the bar McÖztürk");
    expect(sanitizeArrivalCue("by the door Chenoweth", ["Chen"])).toBe("by the door Chenoweth");
  });

  test("strips last names across apostrophe variants (straight vs curly)", () => {
    expect(sanitizeArrivalCue("by the door O’Neill", ["O'Neill"])).toBe("by the door");
    expect(sanitizeArrivalCue("by the door O'Neill", ["O’Neill"])).toBe("by the door");
    expect(sanitizeArrivalCue("by the door OʼNeill", ["O'Neill"])).toBe("by the door");
    expect(sanitizeArrivalCue("by the door O'Neill", ["O'Neill"])).toBe("by the door");
    expect(sanitizeArrivalCue("by the door O'Brien", ["O'Neill"])).toBe("by the door O'Brien");
    expect(sanitizeArrivalCue("by the door O'Neillson", ["O'Neill"])).toBe("by the door O'Neillson");
  });
});
