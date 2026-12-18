import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

test("a past-dated arrival cue is not a current arrival update", () => {
  for (const text of [
    "I arrived yesterday",
    "yesterday I arrived",
    "just arrived yesterday",
    "made it yesterday",
    "I made it last night",
    "waiting outside yesterday",
    "seated yesterday",
    "got a table yesterday",
    "we met yesterday",
    "met up yesterday",
    "on my way yesterday",
    "running late yesterday",
  ]) {
    expect(parseArrivalText(text), text).toBeUndefined();
  }
});

test("the same cues without a past date still read as current", () => {
  expect(parseArrivalText("just arrived")).toEqual({ state: "arrived" });
  expect(parseArrivalText("made it")).toEqual({ state: "arrived" });
  expect(parseArrivalText("we met")).toEqual({ state: "met", wholeRosterMet: false });
  expect(parseArrivalText("on my way")).toEqual({ state: "en_route" });
  expect(parseArrivalText("I'm here, arrived yesterday")).toEqual({ state: "arrived" });
});
