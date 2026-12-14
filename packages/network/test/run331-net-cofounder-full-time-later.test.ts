import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("net-cofounder-full-time-later", () => {
  test("net-cofounder-full-time-later", () => {
    expect(extractCofounderDetails("I can go full time later, nights and weekends for now").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("I can go full time now").commitment).toBe("full_time");
  });
});
