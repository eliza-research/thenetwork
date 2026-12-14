import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-mentorship", () => {
  test("pitch-join-my-mentorship", () => {
    expect(isPitchSlapMessage("Join my mentorship")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
