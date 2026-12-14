import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-conference", () => {
  test("pitch-join-my-conference", () => {
    expect(isPitchSlapMessage("Join my conference")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
