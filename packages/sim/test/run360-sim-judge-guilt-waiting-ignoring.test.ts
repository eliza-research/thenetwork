import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-waiting-ignoring", () => {
  test("sim-judge-guilt-waiting-ignoring", () => {
    { expect(checkMessage("still waiting for your reply").pass).toBe(false); expect(checkMessage("you are ignoring me").pass).toBe(false); expect(checkMessage("stop ignoring me").pass).toBe(false); expect(checkMessage("third time asking, please answer").pass).toBe(false); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("you promised to come").pass).toBe(false); }
    { expect(checkMessage("you're ignoring me").pass).toBe(false); expect(checkMessage("i am waiting for your reply").pass).toBe(false); }
  });
});
