import { describe, expect, test } from "vitest";
import { buildHierarchySpecs } from "../src/pacing/gcra.ts";

describe("core-gcra-org-blank-key", () => {
  test("core-gcra-org-blank-key", () => {
    expect(buildHierarchySpecs({ org: { key: "  ", limit: 10, windowMs: 60000 } })[0]?.key).toBe("org:global"); expect(buildHierarchySpecs({ org: { key: "", limit: 10, windowMs: 60000 } })[0]?.key).toBe("org:global");
    expect(buildHierarchySpecs({ org: { limit: 10, windowMs: 60000 } })[0]?.key).toBe("org:global"); expect(buildHierarchySpecs({ org: { key: "acme", limit: 10, windowMs: 60000 } })[0]?.key).toBe("org:acme");
  });
});
