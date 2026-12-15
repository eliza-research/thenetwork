import { describe, expect, test } from "vitest";
import { projectLegacySlug } from "../src/tags/canonicalize.ts";

describe("core-legacy-slug-padded-id", () => {
  test("core-legacy-slug-padded-id", () => {
    { expect(projectLegacySlug(" interest:film ")).toBe("film"); }
    { expect(projectLegacySlug("interest:film")).toBe("film"); expect(projectLegacySlug("interest:nope")).toBeNull(); }
  });
});
