import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-valued-customer", () => {
  test("sim-judge-banned-valued-customer", () => {
    expect(checkMessage("dear valued customer").pass).toBe(false); expect(checkMessage("as a language model, I suggest").pass).toBe(false); expect(checkMessage("dear customer, welcome").pass).toBe(false);
    expect(checkMessage("see you at the park").pass).toBe(true); expect(checkMessage("as an ai language model").pass).toBe(false);
  });
});
