import { describe, expect, test } from "vitest";
import { agentHref } from "../src/brand/landing.ts";

describe("ui-agenthref-repeated-placeholder", () => {
  test("ui-agenthref-repeated-placeholder", () => {
    const href = agentHref("ChatGPT" as never, { prompt: "hi there", skillUrl: "https://x.test/skill" });
    expect(href).not.toContain("{q}");
    expect(href).not.toContain("{skill}");
  });
});
