import { describe, expect, test } from "vitest";
import {
  buildBotScamSkepticismScript,
  buildDatingOpenerScript,
  buildMemberExpectationScript,
} from "../src/externalMatchmaker.ts";
describe("matchmaker scripts with a blank city", () => {
  test("whitespace-only city falls back instead of printing an empty slot", () => {
    expect(buildDatingOpenerScript({ prospectFirstName: "Alex", cityName: "  " })).toContain("in your city");
    expect(buildBotScamSkepticismScript("Maya", " ")).toContain("in your city");
    expect(buildMemberExpectationScript("")).toContain("your city circle");
  });
  test("controls: a real city is used as-is", () => {
    expect(buildDatingOpenerScript({ prospectFirstName: "Alex", cityName: "NYC" })).toContain("in NYC");
    expect(buildMemberExpectationScript("NYC")).toContain("NYC circle");
  });
});
