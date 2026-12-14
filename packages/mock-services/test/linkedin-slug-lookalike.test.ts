import { describe, expect, test } from "vitest";
import { normalizeLinkedInSlug } from "../src/world/population.ts";

describe("normalizeLinkedInSlug lookalike hosts", () => {
  test("a lookalike host does not yield a LinkedIn slug", () => {
    expect(normalizeLinkedInSlug("https://notlinkedin.com/in/jane-doe")).not.toBe("jane-doe");
    expect(normalizeLinkedInSlug("https://linkedin.com.evil.example/in/jane-doe")).not.toBe("jane-doe");
    expect(normalizeLinkedInSlug("https://evil.example/linkedin.com/in/jane-doe")).not.toBe("jane-doe");
  });

  test("real LinkedIn spellings keep their slug", () => {
    expect(normalizeLinkedInSlug("https://www.linkedin.com/in/jane-doe/")).toBe("jane-doe");
    expect(normalizeLinkedInSlug("https://uk.linkedin.com/in/jane-doe?trk=public")).toBe("jane-doe");
    expect(normalizeLinkedInSlug("linkedin.com/in/jane-doe")).toBe("jane-doe");
    expect(normalizeLinkedInSlug("urn:li:person:jane-doe")).toBe("jane-doe");
    expect(normalizeLinkedInSlug("@Jane-Doe")).toBe("jane-doe");
  });
});
