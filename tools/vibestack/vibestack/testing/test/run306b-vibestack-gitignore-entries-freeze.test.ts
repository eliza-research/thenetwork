import { describe, expect, test } from "vitest";
import { GITIGNORE_ENTRIES } from "../../upgrade.ts";

describe("vibestack gitignore entries", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(GITIGNORE_ENTRIES)).toBe(true);
  });
});
