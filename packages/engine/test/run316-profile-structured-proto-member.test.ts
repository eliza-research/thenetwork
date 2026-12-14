import { describe, expect, test } from "vitest";
import { memberStructuredTags } from "../src/match/profile.ts";

describe("profile-structured-proto-member", () => {
  test("profile-structured-proto-member", () => {
    const w = { input: { entityTags: { someone: [{ tagId: "x" }] } }, ids: ["someone"] } as never;
    expect(memberStructuredTags(w, "constructor" as never, "Friend" as never)).toEqual([]);
  });
});
