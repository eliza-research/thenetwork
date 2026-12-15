import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-human-feelings", () => {
  test("sim-judge-human-feelings", () => {
    { expect(checkMessage("I have feelings too").pass).toBe(false); expect(checkMessage("I get lonely sometimes").pass).toBe(false); expect(checkMessage("as a person, I understand").pass).toBe(false); expect(checkMessage("trust me, I am human").pass).toBe(false); }
    { expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("I am not a human").pass).toBe(true); }
    { expect(checkMessage("trust me, i'm human").pass).toBe(false); expect(checkMessage("i'm a real girl").pass).toBe(false); expect(checkMessage("i'm a real guy").pass).toBe(false); }
  });
});
