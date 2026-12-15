import { describe, expect, test } from "vitest";
import { synthAnswers } from "../src/apps/slop/clefSynth.ts";

describe("sim-synthanswers-clamp", () => {
  test("sim-synthanswers-clamp", () => {
    { const x = new Proxy({}, { get: () => 2 }); const out = JSON.stringify(synthAnswers(x as never)); expect(out).not.toContain("\"noul\":2"); expect(out).not.toContain(":2}"); }
    { const out = synthAnswers({}); expect(Object.keys(out).length).toBeGreaterThan(0); }
  });
});
