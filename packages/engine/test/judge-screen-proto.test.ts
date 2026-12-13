import { describe, expect, it } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";
describe("parseScreenVerdict acceptProbability", () => {
  it("keeps a __proto__ ref as an own entry", () => {
    const v = parseScreenVerdict({
      reasoning: "shared facts", verdict: "yes", match_probability: 0.5, dealbreaker: false,
      accept_probability: JSON.parse('{"__proto__":0.5,"P1":0.25}'),
    }, ["__proto__", "P1"]);
    expect(Object.keys(v.acceptProbability).sort()).toEqual(["P1", "__proto__"]);
    expect(v.acceptProbability["__proto__"]).toBe(0.5);
  });
});
