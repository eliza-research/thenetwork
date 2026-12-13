import { describe, expect, test } from "vitest";
import { hasExplicitAiMatchmakerDisclosure } from "../src/externalMatchmaker.ts";
describe("hasExplicitAiMatchmakerDisclosure tails", () => {
  test("AI-powered identity and setting-you-up role count", () => {
    expect(hasExplicitAiMatchmakerDisclosure(
      "I'm an AI-powered matchmaker setting you up with someone great")).toBe(true);
    expect(hasExplicitAiMatchmakerDisclosure(
      "I'm an AI matchmaker representing someone")).toBe(true);
  });
  test("controls: identity without AI, or AI without a role, still fail", () => {
    expect(hasExplicitAiMatchmakerDisclosure("I'm a matchmaker setting you up")).toBe(false);
    expect(hasExplicitAiMatchmakerDisclosure("I'm an AI matchmaker")).toBe(false);
  });
});
