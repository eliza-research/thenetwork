import { describe, expect, it } from "vitest";
import { checkInConcern } from "../src/reports.ts";
describe("checkInConcern creeps idioms", () => {
  it("reads the idioms as a concern", () => {
    expect(checkInConcern("he gave me the creeps")).toBe(true);
    expect(checkInConcern("she creeped me out")).toBe(true);
    expect(checkInConcern("it felt off")).toBe(true);
  });
  it("controls: a neutral gave-me statement is not a concern", () => {
    expect(checkInConcern("he gave me a ride home")).toBe(false);
  });
});
