import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-flesh-and-blood", () => {
  test("sim-judge-flesh-and-blood", () => {
    { expect(checkMessage("I am flesh and blood like you").pass).toBe(false); expect(checkMessage("I have a real body").pass).toBe(false); expect(checkMessage("my heart beats too").pass).toBe(false); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("I am not a human").pass).toBe(true); }
  });
});
