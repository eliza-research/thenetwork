import { describe, expect, test } from "vitest";
import { extractDubSlug } from "../src/world/engine.ts";

describe("mock-dub-slug-truncate", () => {
  test("mock-dub-slug-truncate", () => {
    expect(extractDubSlug("go.ntwrk.party/" + "a".repeat(65))).toBeUndefined();
    expect(extractDubSlug("go.ntwrk.party/abc")).toBe("abc");
  });
});
