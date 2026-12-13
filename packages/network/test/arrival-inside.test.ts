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
