import { afterEach, describe, expect, it, vi } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

const stubTags = (tags: unknown): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json({
          hasAccount: true,
          held: false,
          enabledDomains: ["business"],
          availableDomains: ["dating", "friendship", "business"],
          tags,
        }),
      ),
    ),
  );
};

describe("readLanes tag parsing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("trims padded tags and dedupes them against the canonical spelling", async () => {
    stubTags([" interest:bouldering ", "interest:bouldering", "  ", "interest:wine"]);
    const result = await readLanes();
    expect(result.tags).toEqual(["interest:bouldering", "interest:wine"]);
  });

  it("keeps clean tags as they are and drops non-string entries", async () => {
    stubTags(["interest:bouldering", 42, null, "\tlifestyle:kosher\n"]);
    const result = await readLanes();
    expect(result.tags).toEqual(["interest:bouldering", "lifestyle:kosher"]);
  });
});
