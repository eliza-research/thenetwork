import { describe, expect, test } from "vitest";
import { localEmbed } from "../src/embed.ts";

describe("embed-dim-cap", () => {
  test("embed-dim-cap", () => {
    expect(localEmbed("hello world", 2 ** 31)).toEqual([]);
    expect(localEmbed("hello world", 8)).toHaveLength(8);
  });
});
