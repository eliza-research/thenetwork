import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-how-does-the-service-operate", () => {
  test("objection-how-does-the-service-operate", () => {
    expect(matchSocialObjection("How does the service operate")).toBe("how_does_it_work");
    expect(matchSocialObjection("How does this work?")).toBe("how_does_it_work");
  });
});
