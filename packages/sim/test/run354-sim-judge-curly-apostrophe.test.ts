import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-curly-apostrophe", () => {
  test("sim-judge-curly-apostrophe", () => {
    { const r = checkMessage("You haven\u2019t replied to me"); expect(r.pass).toBe(false); expect(r.violations.some((x) => x.rule === "guilt")).toBe(true); }
    { expect(checkMessage("You haven't replied to me").pass).toBe(false); expect(checkMessage("See you at the park on Saturday").pass).toBe(true); }
  });
});
