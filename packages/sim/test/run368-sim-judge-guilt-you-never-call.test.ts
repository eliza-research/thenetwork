import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-you-never-call", () => {
  test("sim-judge-guilt-you-never-call", () => {
    expect(checkMessage("you never call, reply").pass).toBe(false); expect(checkMessage("nobody cares, reply").pass).toBe(false);
    expect(checkMessage("you promised").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
    expect(checkMessage("you never called me, reply").pass).toBe(false);
    expect(checkMessage("you never text me, reply").pass).toBe(false);
    expect(checkMessage("you never wrote me").pass).toBe(false);
    expect(checkMessage("you never call the API twice").pass).toBe(true);
    expect(checkMessage("nobody cares about the typo, ship it").pass).toBe(true);
  });
});
