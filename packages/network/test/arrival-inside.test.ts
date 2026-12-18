import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText inside cues", () => {
  test("i'm inside, indoors and just got in read as arrived like i'm here", () => {
    expect(parseArrivalText("i'm here")).toEqual({ state: "arrived" });
    expect(parseArrivalText("i'm inside")).toEqual({ state: "arrived" });
    expect(parseArrivalText("i am inside now")).toEqual({ state: "arrived" });
    expect(parseArrivalText("i'm indoors")).toEqual({ state: "arrived" });
    expect(parseArrivalText("just got in")).toEqual({ state: "arrived" });
  });

  test("not inside yet and an inside joke are not arrival", () => {
    expect(parseArrivalText("i'm not inside yet")?.state).not.toBe("arrived");
    expect(parseArrivalText("that was an inside joke")?.state).not.toBe("arrived");
  });
});

test.each([
  "I just got in a taxi", "I just got in the car", "I just got in touch with her",
  "I'm inside the train", "I'm indoors at home", "He just got in", "I'm inside?",
])("other places and actions do not announce arrival: %s", text => {
  expect(parseArrivalText(text)?.state).not.toBe("arrived");
});

test("a direct first-person arrival can include punctuation", () => {
  expect(parseArrivalText("I just got in!")).toEqual({ state: "arrived" });
  expect(parseArrivalText("I’m inside now.")).toEqual({ state: "arrived" });
});
