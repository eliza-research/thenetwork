import { describe, expect, test } from "vitest";
import { validateLab } from "../src/lab.ts";

describe("validateLab", () => {
  test("a padded or capitalised arm and app still name the run", () => {
    expect(validateLab({ arms: [" Push_V2 ", "CONSENT"], seeds: [1], days: 1, app: " Love " }))
      .toEqual({ arms: ["push_v2", "consent"], seeds: [1], days: 1, app: "love" });
    expect(validateLab({ arms: ["consent", " Consent "], seeds: [2], days: 3, app: "  " }))
      .toEqual({ arms: ["consent"], seeds: [2], days: 3, app: "ntwrk" });
  });

  test("an unknown arm or app is still refused", () => {
    expect(validateLab({ arms: ["nope"], seeds: [1], days: 1 })).toMatch(/arms must be/);
    expect(validateLab({ arms: ["consent"], seeds: [1], days: 1, app: "nope" })).toMatch(/app must be/);
  });
});
