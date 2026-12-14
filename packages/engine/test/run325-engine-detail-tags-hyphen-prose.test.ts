import { describe, expect, test } from "vitest";
import { detailProse, detailTags } from "../src/packs/network/taxonomy.ts";

describe("engine-detail-tags-hyphen-prose", () => {
  test("engine-detail-tags-hyphen-prose", () => {
    expect(detailTags("tags: step-ahead, chess meet at the park")).toEqual(["step-ahead", "chess"]);
    expect(detailProse("tags: chess, run_club meet at the park")).toContain("meet at the park"); expect(detailTags("tags: moonshot_8rung")).toEqual(["moonshot_8rung"]);
  });
});
