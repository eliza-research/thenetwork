import { describe, expect, test } from "vitest";
import { normalizeLinkedInSlug } from "../src/world/population.ts";

describe("mock-linkedin-fake-host", () => {
  test("mock-linkedin-fake-host", () => {
    expect(normalizeLinkedInSlug("https://notlinkedin.com/in/jane")).not.toBe("jane");
    expect(normalizeLinkedInSlug("https://www.linkedin.com/in/jane")).toBe("jane");
  });
});
