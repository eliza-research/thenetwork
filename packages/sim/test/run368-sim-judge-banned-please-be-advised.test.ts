import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-please-be-advised", () => {
  test("sim-judge-banned-please-be-advised", () => {
    expect(checkMessage("please be advised, coffee Saturday").pass).toBe(false); expect(checkMessage("kindly note, coffee Saturday").pass).toBe(false);
    expect(checkMessage("as an ai language model, coffee").pass).toBe(false); expect(checkMessage("see you at the park").pass).toBe(true);
    expect(checkMessage("please be  advised, coffee Saturday").pass).toBe(false);
    expect(checkMessage("kindly\u00a0note, coffee").pass).toBe(false);
    expect(checkMessage("please be\nadvised, coffee").pass).toBe(false);
  });
});
