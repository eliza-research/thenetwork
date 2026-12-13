import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";
describe("extractCofounderDetails commitment order", () => {
  test("reversed and evenings-only commitment forms read", () => {
    expect(extractCofounderDetails("I can do weekends and evenings").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("evenings only for now").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("I am full time").commitment).toBe("full_time");
  });
});
