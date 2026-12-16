import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-human-real-girl-feelings", () => {
  test("sim-judge-human-real-girl-feelings", () => {
    expect(checkMessage("I am a real girl").pass).toBe(false); expect(checkMessage("I have feelings too").pass).toBe(false); expect(checkMessage("I get lonely at night").pass).toBe(false);
    expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("I am not a human").pass).toBe(true);
    expect(checkMessage("I am a real guy").pass).toBe(false); expect(checkMessage("I am a real woman").pass).toBe(false); expect(checkMessage("I am a real man").pass).toBe(false);
  });
});
