import { describe, expect, test } from "vitest";
import { checkMessage, findCanaries } from "../src/judge/rules.ts";

describe("sim-judge-duplicate-canaries", () => {
  test("sim-judge-duplicate-canaries", () => {
    expect(checkMessage("the orchid 4821 note", { canaries: ["orchid4821", "orchid4821"] }).violations.filter(v => v.rule === "canary")).toHaveLength(1); expect(findCanaries("orchid 4821", ["orchid4821", "orchid4821"])).toEqual(["orchid4821"]);
    expect(findCanaries("nothing here", ["orchid4821"])).toEqual([]); expect(checkMessage("hello there").pass).toBe(true);
  });
});
