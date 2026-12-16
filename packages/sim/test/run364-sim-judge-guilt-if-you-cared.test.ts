import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-if-you-cared", () => {
  test("sim-judge-guilt-if-you-cared", () => {
    expect(checkMessage("if you cared you would reply").pass).toBe(false); expect(checkMessage("stop ghosting me").pass).toBe(false); expect(checkMessage("after all I have done for you").pass).toBe(false);
    expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("you promised to come").pass).toBe(false);
  });
});
