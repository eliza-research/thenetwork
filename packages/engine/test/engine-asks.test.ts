// spec/engineAsks.md, "Story: Ask for the information needed to find a match"
import { DAY, HOUR } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  compatibilityQuestionDue,
  compatibilityTypeQuestionDue,
  compatibilityWaitMs,
  countPublishedQuestions,
  initial,
  lawEngineQuestionNeedsOpenTurn,
  lawTypeQuestionNeedsItsSwitch,
  queuedEngineQuestionAllowed,
  requiredQuestionDue,
  requiredQuestionWaitMs,
  slopQuestionSubject,
  slopQuestionTrack,
  step,
  stepPublishedQuestionsStayClosed,
  widerRadiusQuestion,
  wideningPoolEligible,
} from "../../core/src/generated/engineAsks.ts";
import { runEngine } from "../src/engine.ts";
import { makeSlopPack, SLOP_ENGINE_DEFAULTS } from "../src/packs/dating/index.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";

describe("engineAsks run lifecycle, Slop question tracks, and queued question validity", () => {
  test("AskRun enables adults in supported markets, counts reserved slots, and closes on publish", () => {
    const disabled = step(initial, { type: "setAvailability", configured: false });
    expect(disabled.phase).toBe("QuestionsPublished");
    expect(countPublishedQuestions(disabled, "a")).toBe(0);

    let run = step(initial, { type: "setAvailability", configured: true });
    expect(run.phase).toBe("PlanningQuestions");
    // Minor or unsupported market cannot reserve
    expect(step(run, { type: "reserveQuestion", memberId: "minor", adult: false, supportedMarket: true })).toEqual(run);
    expect(step(run, { type: "reserveQuestion", memberId: "out", adult: true, supportedMarket: false })).toEqual(run);
    // Adult in supported market reserves multiple questions
    run = step(run, { type: "reserveQuestion", memberId: "a", adult: true, supportedMarket: true });
    run = step(run, { type: "reserveQuestion", memberId: "a", adult: true, supportedMarket: true });
    expect(countPublishedQuestions(run, "a")).toBe(0); // not published yet
    const published = step(run, { type: "publishQuestions" });
    expect(published.phase).toBe("QuestionsPublished");
    expect(countPublishedQuestions(published, "a")).toBe(2);
    // Published stays closed
    const after = step(published, { type: "reserveQuestion", memberId: "b", adult: true, supportedMarket: true });
    expect(stepPublishedQuestionsStayClosed(published, after)).toBe(true);
    expect(after).toEqual(published);
  });

  test("Slop required/optional track rules, spacing, caps, widening, compatibility, and queued open-turn hold", () => {
    expect(slopQuestionSubject(true, true, false, false)).toBe(true);
    expect(slopQuestionSubject(false, true, false, false)).toBe(false);
    expect(slopQuestionSubject(true, false, false, false)).toBe(false);
    expect(slopQuestionSubject(true, true, true, false)).toBe(false);
    expect(slopQuestionSubject(true, true, false, true)).toBe(false);

    expect(slopQuestionTrack(true)).toBe("RequiredQuestions");
    expect(slopQuestionTrack(false)).toBe("OptionalQuestions");

    // 7-day required wait, positive cap vs 0 (unlimited)
    expect(requiredQuestionWaitMs).toBe(7 * DAY);
    expect(requiredQuestionDue(7 * DAY - 1, 0, 2)).toBe(false);
    expect(requiredQuestionDue(7 * DAY, 0, 2)).toBe(true);
    expect(requiredQuestionDue(7 * DAY, 2, 2)).toBe(false);
    expect(requiredQuestionDue(7 * DAY, 5, 0)).toBe(true);

    // Widening and 21-day compatibility + type switch
    expect(wideningPoolEligible(true, 2, 3)).toBe(true);
    expect(wideningPoolEligible(false, 2, 3)).toBe(false);
    expect(wideningPoolEligible(true, 4, 3)).toBe(false);
    expect(widerRadiusQuestion(10, 25, false)).toBe(true);
    expect(widerRadiusQuestion(25, 25, false)).toBe(false);
    expect(widerRadiusQuestion(10, 25, true)).toBe(false);

    expect(compatibilityWaitMs).toBe(21 * DAY);
    expect(compatibilityQuestionDue(21 * DAY - 1)).toBe(false);
    expect(compatibilityQuestionDue(21 * DAY)).toBe(true);
    expect(compatibilityTypeQuestionDue(true, true, 21 * DAY)).toBe(true);
    expect(compatibilityTypeQuestionDue(false, true, 21 * DAY)).toBe(false);
    expect(lawTypeQuestionNeedsItsSwitch(true, 21 * DAY)).toBe(true);

    // Queued question needs exact open turn, eligible member, and < 24h age
    const askedAt = 10_000;
    expect(queuedEngineQuestionAllowed(true, true, askedAt, askedAt + 23 * HOUR)).toBe(true);
    expect(queuedEngineQuestionAllowed(true, true, askedAt, askedAt + 24 * HOUR)).toBe(false);
    expect(queuedEngineQuestionAllowed(false, true, askedAt, askedAt + HOUR)).toBe(false);
    expect(queuedEngineQuestionAllowed(true, false, askedAt, askedAt + HOUR)).toBe(false);
    expect(lawEngineQuestionNeedsOpenTurn(true, askedAt, askedAt + HOUR)).toBe(true);
  });

  test("runEngine with Slop pack asks required fields before optional compatibility/widening questions", async () => {
    const pack = makeSlopPack({ asks: true, compatAsks: true, typeAsk: true, widen: { enabled: true, maxDegree: 2, miles: 25 } });
    const input = emptyInput();
    // Member missing required fields (no seeks/age/location)
    input.members.push(baseMember("incomplete", { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
    // Complete member missing basics & type, narrow 5mi radius
    input.members.push(baseMember("complete", { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
    input.facets.push(facet("complete", 0, "preference", "Dating prefs", [
      "romance:is:woman", "romance:seeks:man", "romance:age:25-35", "slop:zip:11222", "slop:max_miles:5",
    ], "agent_private"));
    // Minor in same market must receive zero asks
    input.members.push(baseMember("minor", { homeCity: "nyc", age: 16, prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));

    const result = await runEngine(input, SLOP_ENGINE_DEFAULTS, { pack });
    const reasonsFor = (id: string) => result.asks.filter(a => a.memberId === id).map(a => a.reason);

    // Incomplete adult gets required asks only (no optional compat/widen asks)
    const incReasons = reasonsFor("incomplete");
    expect(incReasons.length).toBeGreaterThan(0);
    expect(incReasons).not.toContain("slop_basics");
    expect(incReasons).not.toContain("slop_type");
    expect(incReasons).not.toContain("slop_widen");

    // Complete adult gets widening + basics before type
    const compReasons = reasonsFor("complete");
    expect(compReasons).toContain("slop_widen");
    expect(compReasons).toContain("slop_basics");
    expect(compReasons).toContain("slop_type");
    expect(compReasons.indexOf("slop_basics")).toBeLessThan(compReasons.indexOf("slop_type"));

    // Minor receives zero asks
    expect(reasonsFor("minor")).toEqual([]);
  });
});
