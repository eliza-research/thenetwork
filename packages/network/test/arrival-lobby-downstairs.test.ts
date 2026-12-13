import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival lobby and downstairs", () => {
  test("lobby and downstairs forms read as arrived", () => {
    expect(parseArrivalText("I'm in the lobby")).toEqual({ state: "arrived" });
    expect(parseArrivalText("waiting downstairs")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm downstairs")).toEqual({ state: "arrived" });
    expect(parseArrivalText("I'm here")).toEqual({ state: "arrived" });
  });
});
