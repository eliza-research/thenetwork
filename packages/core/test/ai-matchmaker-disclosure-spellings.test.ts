import { describe, expect, it } from "vitest";
import { hasExplicitAiMatchmakerDisclosure } from "../src/externalMatchmaker.ts";

describe("hasExplicitAiMatchmakerDisclosure spellings", () => {
  it("reads hyphenated and dotted identity spellings like the spaced form", () => {
    expect(hasExplicitAiMatchmakerDisclosure("Hi, I'm an AI matchmaker representing Alex")).toBe(true);
    expect(hasExplicitAiMatchmakerDisclosure("Hi, I'm an AI-matchmaker representing Alex")).toBe(true);
    expect(hasExplicitAiMatchmakerDisclosure("Hi, I'm an A.I. matchmaker representing Alex")).toBe(true);
    expect(hasExplicitAiMatchmakerDisclosure("Hi, I'm an AI_matchmaker representing Alex")).toBe(true);
    expect(hasExplicitAiMatchmakerDisclosure("An automated-matchmaker setting-up an intro")).toBe(true);
    expect(hasExplicitAiMatchmakerDisclosure("An AI matchmaker writing on-behalf-of Alex")).toBe(true);
  });

  it("still needs both identity and role", () => {
    expect(hasExplicitAiMatchmakerDisclosure("Hi, I'm an AI-matchmaker")).toBe(false);
    expect(hasExplicitAiMatchmakerDisclosure("Hi, I'm a human matchmaker representing Alex")).toBe(false);
    expect(hasExplicitAiMatchmakerDisclosure("Alex is looking for a matchmaker")).toBe(false);
  });
});
