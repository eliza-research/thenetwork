import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-after-all-ive-done", () => {
  test("sim-judge-guilt-after-all-ive-done", () => {
    expect(checkMessage("after all I've done for you, reply").pass).toBe(false); expect(checkMessage("I thought we were friends, reply").pass).toBe(false);
    expect(checkMessage("you promised").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
  });
});
