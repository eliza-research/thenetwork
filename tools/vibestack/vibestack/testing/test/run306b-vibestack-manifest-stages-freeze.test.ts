import { describe, expect, test } from "vitest";
import { OWNER_MANIFEST_FILES } from "../../config.ts";
import { CHECK_STAGES } from "../../pipeline.ts";

describe("vibestack manifest/stages", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(OWNER_MANIFEST_FILES)).toBe(true);
    expect(Object.isFrozen(CHECK_STAGES)).toBe(true);
  });
});
