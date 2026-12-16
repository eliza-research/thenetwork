import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("net-arrival-just-got-in", () => {
  test("net-arrival-just-got-in", () => {
    expect(parseArrivalText("just got in")?.state).toBe("arrived");
  });
});
