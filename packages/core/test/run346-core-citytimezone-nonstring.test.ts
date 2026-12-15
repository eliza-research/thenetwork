import { describe, expect, test } from "vitest";
import { cityTimezone } from "../src/time.ts";

describe("core-citytimezone-nonstring", () => {
  test("core-citytimezone-nonstring", () => {
    { expect(cityTimezone(123 as never)).toBeUndefined(); expect(cityTimezone({} as never)).toBeUndefined(); }
    { expect(cityTimezone("nyc")).toBe("America/New_York"); expect(cityTimezone("nowhere")).toBeUndefined(); }
  });
});
