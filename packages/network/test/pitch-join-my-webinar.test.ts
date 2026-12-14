import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-join-my-webinar", () => {
  test("pitch-join-my-webinar", () => {
    expect(isPitchSlapMessage("Join my webinar")).toBe(true);
    expect(isPitchSlapMessage("Sign up for my course")).toBe(true);
  });
});
