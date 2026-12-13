import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize acronym plural", () => {
  test("plural acronyms keep the acronym", () => {
    expect(humanize("apis")).toBe("APIs");
    expect(humanize("llms")).toBe("LLMs");
    expect(humanize("api_keys")).toBe("API Keys");
    expect(humanize("boss")).toBe("Boss");
  });
});
