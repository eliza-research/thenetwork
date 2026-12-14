import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-workshop-series", () => {
  test("pitch-join-my-workshop-series", () => {
    expect(isPitchSlapMessage("Join my workshop series")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
