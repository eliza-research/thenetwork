import { describe, expect, test } from "vitest";
import { agentHref } from "../src/brand/landing.ts";

describe("agentHref with a blank value to carry", () => {
  test("a blank prompt or skill URL makes no link", () => {
    expect(agentHref("ChatGpt", { prompt: "  ", skillUrl: "https://example.com/SKILL.md" })).toBeUndefined();
    expect(agentHref("Hermes", { prompt: "Read this", skillUrl: "" })).toBeUndefined();
  });

  test("a filled prompt still links", () => {
    expect(agentHref("ChatGpt", { prompt: "Read this", skillUrl: "" })).toBe("https://chatgpt.com/?q=Read%20this");
    expect(agentHref("Hermes", { prompt: "", skillUrl: "https://example.com/SKILL.md" })).toBe("hermes://skill/install?identifier=https%3A%2F%2Fexample.com%2FSKILL.md");
  });
});
