import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines slash-prefixed tokens", () => {
  it("reads a slash-prefixed token like the bare token", () => {
    expect(extractMemberRedLines([{ tags: ["/vegan"], value: "" }]).vegan).toBe(true);
    expect(extractMemberRedLines([{ tags: [], value: "//halal" }]).halal).toBe(true);
    expect(extractMemberRedLines([{ tags: ["/book_club"], value: "" }]).hasVenueRedLines).toBe(false);
    expect(extractMemberRedLines([{ tags: ["/unknown"], value: "" }]).vegan).toBe(false);
  });
});
