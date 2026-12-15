import { describe, expect, test } from "vitest";
import { worldHasEntityTags } from "../src/match/profile.ts";

describe("eng-world-tags-string-list", () => {
  test("eng-world-tags-string-list", () => {
    expect(worldHasEntityTags({ input: { entityTags: { a: "x" } } } as never)).toBe(false);
    expect(worldHasEntityTags({ input: { entityTags: { a: [{}] } } } as never)).toBe(true);
    expect(worldHasEntityTags({ input: { entityTags: {} } } as never)).toBe(false);
  });
});
