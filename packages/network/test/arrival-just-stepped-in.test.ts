import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-just-stepped-in", () => {
  test("arrival-just-stepped-in", () => {
    expect(parseArrivalText("Just stepped in")?.state).toBe("arrived");
    expect(parseArrivalText("Just arrived")?.state).toBe("arrived");
  });
});
