import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-seminar", () => {
  test("pitch-join-my-seminar", () => {
    expect(isPitchSlapMessage("Join my seminar")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
