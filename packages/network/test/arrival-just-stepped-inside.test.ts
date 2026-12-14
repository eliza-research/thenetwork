import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-just-stepped-inside", () => {
  test("arrival-just-stepped-inside", () => {
    expect(parseArrivalText("Just stepped inside")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
