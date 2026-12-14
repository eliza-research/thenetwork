import { describe, expect, test } from "vitest";
import { PLUGINS, SITE } from "./build.ts";

describe("plugin site and skill tables", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SITE)).toBe(true);
    expect(Object.isFrozen(PLUGINS)).toBe(true);
    expect(Object.isFrozen(PLUGINS.openai)).toBe(true);
    expect(Object.isFrozen(PLUGINS.claude)).toBe(true);
  });
});
