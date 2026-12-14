import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-programme", () => {
  test("pitch-join-my-programme", () => {
    expect(isPitchSlapMessage("Join my programme")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
