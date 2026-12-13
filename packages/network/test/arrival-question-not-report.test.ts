import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival questions", () => {
  test("does not read a question to the partner as the sender arriving", () => {
    expect(parseArrivalText("have you made it?")).toBeUndefined();
    expect(parseArrivalText("are you seated?")).toBeUndefined();
    expect(parseArrivalText("are you here now?")).toBeUndefined();
    expect(parseArrivalText("you here now?")).toBeUndefined();
    expect(parseArrivalText("sorry, are you here now?")).toBeUndefined();
  });

  test("keeps genuine arrival reports", () => {
    expect(parseArrivalText("made it")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm here, are you?")).toEqual({ state: "arrived" });
    expect(parseArrivalText("seated")).toEqual({ state: "seated" });
    expect(parseArrivalText("where are you?")).toEqual({ state: "cannot_find" });
  });
});
