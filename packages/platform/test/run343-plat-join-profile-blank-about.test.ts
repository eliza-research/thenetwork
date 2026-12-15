import { describe, expect, test } from "vitest";
import { joinProfileText } from "../src/accounts.ts";

describe("plat-join-profile-blank-about", () => {
  test("plat-join-profile-blank-about", () => {
    expect(joinProfileText({ about: "   ", neighborhood: "Astoria", zip: "11101" })).toBeUndefined();
    expect(joinProfileText({ about: "  I like chess. ", neighborhood: " Astoria ", zip: "11101" })).toBe("I like chess.\nI live in Astoria.\nMy zip is 11101.");
  });
});
