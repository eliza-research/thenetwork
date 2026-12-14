import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-retreat", () => {
  test("pitch-join-my-retreat", () => {
    expect(isPitchSlapMessage("Join my retreat")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
