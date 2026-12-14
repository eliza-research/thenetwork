import { describe, expect, test } from "vitest";
import { joinProfileText } from "../src/accounts.ts";

describe("join-profile-blank-about", () => {
  test("join-profile-blank-about", () => {
    expect(joinProfileText({ about: "   ", neighborhood: "Chelsea" })).toBeUndefined();
    expect(joinProfileText({ about: "I run.", neighborhood: "Chelsea" })).toContain("I run.");
  });
});
