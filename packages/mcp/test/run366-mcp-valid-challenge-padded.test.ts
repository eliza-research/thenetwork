import { describe, expect, test } from "vitest";
import { validChallenge } from "../src/util.ts";

describe("mcp-valid-challenge-padded", () => {
  test("mcp-valid-challenge-padded", () => {
    const challenge = "A".repeat(43);
    expect(validChallenge(challenge)).toBe(true);
    expect(validChallenge(`${challenge}=`)).toBe(true);
    expect(validChallenge("short")).toBe(false);
  });
});
