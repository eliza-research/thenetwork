import { describe, expect, test } from "vitest";
import { consentOf, parseProbeReply } from "../src/classify.ts";

describe("consent exclusion conditions", () => {
  test("a yes that excludes a person, purpose or place stays open", () => {
    const conditioned = [
      "Yes, but not with him",
      "Yes, but not with a man",
      "Sure, but not with her",
      "Yes, but not alone with him",
      "Yes, but not for dating",
      "Yes, but not at his place",
      "Yes, but not at my place",
      "Yes, but not at our place",
      "Yes, but not at my house",
      "Yes, but not at your place",
      "Yes, but not at home",
      "Yes, but not at work",
      "Yes, but not at the office",
      "Yes, but not at school",
      "Yes, but not at the movies",
      "Yes, but not at the hotel",
      "Yes, but not with him anymore",
      "Yes, just not with him anymore",
      "Yes, though not with him anymore",
      "Sure, but not with him anymore, he was rude last time",
      "Yes, I'm in, but not with him anymore after what happened",
      "Yes, just not with him",
      "Yes, though not with him",
      "Yes, not with him though",
      "Yes, not with him",
      "Sure, not with her",
      "Yes, but not at the park",
      "Yes, but not at a bar",
      "yes but I'd rather not go to a bar",
      "Yes, I'd rather not meet in a bar",
      "Sure, but I'd rather not meet at the park",
      "Yes, but I would rather not do bars",
      "Yes, but rather not at a club",
      "Sure, rather not in a restaurant",
      "Yes, but I'd rather not meet at a cafe",
      "Sure, I'd rather not go to the brewery",
      "yes but I'd rather not go to that bar",
      "yes but I'd rather not go to a loud bar",
      "yes but I'd rather not meet in a crowded cafe",
      "Yes, but without him",
      "Yes, but not him",
      "Yes but not w/ him",
      "Yes, but not as a date",
      "Sí, pero no con él",
    ];
    for (const sample of conditioned) {
      expect(consentOf(sample), sample).toEqual({ answer: "unclear", why: "conditional" });
    }
  });

  test("plain answers and time refusals keep their reading", () => {
    expect(consentOf("Yes")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("I'm not with him anymore. Yes!")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("No, not with him")).toEqual({ answer: "no", why: "refusal" });
    expect(consentOf("No, I'd rather not go to a bar")).toEqual({ answer: "no", why: "refusal" });
    expect(consentOf("No, I'd rather not go to that loud bar")).toEqual({ answer: "no", why: "refusal" });
    expect(consentOf("I'd rather not go to the party")).toEqual({ answer: "no", why: "refusal" });
    expect(consentOf("Yes, but I'd rather not")).toEqual({ answer: "no", why: "refusal" });
    const options = [{ key: "thu", label: "Thursday", start: 1, end: 2 }, { key: "fri", label: "Friday", start: 3, end: 4 }];
    const timed = parseProbeReply("Yes, but not Friday", options);
    expect(timed.answer).toBe("yes");
    expect(timed.keys).toEqual(["thu"]);
    const person = parseProbeReply("Yes, but not with him", options);
    expect(person).toEqual({ answer: "unclear", keys: [], why: "conditional" });
    const venue = parseProbeReply("Yes, but not at the park", options);
    expect(venue).toEqual({ answer: "unclear", keys: [], why: "conditional" });
  });
});

describe("probe selection errors", () => {
  const options = [
    { key: "a", label: "Thursday 7pm", start: 1, end: 2 },
    { key: "b", label: "Saturday 11am", start: 3, end: 4 },
    { key: "c", label: "Sunday 2pm", start: 5, end: 6 },
  ];
  const read = (text: string) => {
    const r = parseProbeReply(text, options);
    return [r.answer, r.keys];
  };

  test("'why not <day>' proposes that day", () => {
    expect(read("Why not Saturday")).toEqual(["yes", ["b"]]);
    expect(read("why not thursday")).toEqual(["yes", ["a"]]);
    expect(read("why not sunday then")).toEqual(["yes", ["c"]]);
    expect(read("why not the first one")).toEqual(["yes", ["a"]]);
    expect(read("Why not")).toEqual(["yes", ["a", "b", "c"]]);
    expect(read("Sure, why not. Saturday")).toEqual(["yes", ["b"]]);
    expect(read("yes, not Sunday though")).toEqual(["yes", ["a", "b"]]);
  });

  test("a bare clock names a time, not every option", () => {
    expect(read("7 works for me")).toEqual(["yes", ["a"]]);
    expect(read("7 sounds good")).toEqual(["yes", ["a"]]);
    expect(read("11 works")).toEqual(["yes", ["b"]]);
    expect(read("2:00 works")).toEqual(["yes", ["c"]]);
    for (const sample of ["5 works", "10:30 works", "8 works for me", "7:30 works", "12 works",
      "31 works", "24:00 works", "25 works", "99:30 works", "31pm works", "19pm works"])
      expect(read(sample), sample).toEqual(["unclear", []]);
    expect(read("19 works")).toEqual(["yes", ["a"]]);
    expect(read("2 works")).toEqual(["yes", ["b"]]);
    expect(read("7pm works")).toEqual(["yes", ["a"]]);
    expect(read("at 2 works")).toEqual(["unclear", []]);
  });

  test("an excluded last option stays out", () => {
    for (const sample of [
      "All of them except the last", "any of them except the last", "all work except the last",
      "whichever except the last", "All of them except the last one", "any of them but the last one",
      "all three but the last", "everything except the last", "any day but the last",
    ]) expect(read(sample), sample).toEqual(["yes", ["a", "b"]]);
    expect(read("All three but Thursday")).toEqual(["yes", ["b", "c"]]);
    expect(read("All three except Thursday")).toEqual(["yes", ["b", "c"]]);
    expect(read("the last works")).toEqual(["yes", ["c"]]);
  });
});
