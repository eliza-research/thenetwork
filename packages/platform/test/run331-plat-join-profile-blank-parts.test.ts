import { describe, expect, test } from "vitest";
import { joinProfileText } from "../src/accounts.ts";

describe("plat-join-profile-blank-parts", () => {
  test("plat-join-profile-blank-parts", () => {
    expect(joinProfileText({ about: " I like chess. ", neighborhood: " ", zip: " " })).toBe("I like chess.");
    expect(joinProfileText({ about: "I like chess.", neighborhood: "Astoria", zip: "11103" })).toBe("I like chess.\nI live in Astoria.\nMy zip is 11103.");
  });
});
