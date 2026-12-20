import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (options: unknown) => ({ type: "probe_sent", at: 0, payload: { options } }) as never;

describe("probe option counts in event lines", () => {
  test("a count that is not a positive whole number is not stated", () => {
    for (const options of [-2, 1.5, {}, "3", Number.NaN]) {
      expect(describeEvent(row(options)).text).toBe("Probe sent");
    }
  });
  test("a real count is still stated, singular and plural", () => {
    expect(describeEvent(row(1)).text).toBe("Probe sent with 1 time option");
    expect(describeEvent(row(3)).text).toBe("Probe sent with 3 time options");
  });
});
