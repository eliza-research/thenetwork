import { describe, expect, test } from "vitest";
import { localEmbed } from "../src/embed.ts";

describe("eng-local-embed-huge-dim", () => {
  test("eng-local-embed-huge-dim", () => {
    expect(localEmbed("chess club", 1000000000)).toEqual([]);
    expect(localEmbed("chess club", 8193)).toEqual([]);
    expect(localEmbed("chess club", 8)).toHaveLength(8);
  });
});
