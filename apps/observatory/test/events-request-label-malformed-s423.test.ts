import { describe, expect, test } from "vitest";
import { requestLabel } from "../src/events.ts";
describe("request label from a malformed want", () => {
  test("a malformed tag or category falls back to a social request", () => {
    expect(requestLabel({ tags: [{}] })).toBe("a social request");
    expect(requestLabel({ tags: [["tennis"]] })).toBe("a social request");
    expect(requestLabel({ tags: ["  "] })).toBe("a social request");
    expect(requestLabel({ category: {} })).toBe("a social request");
    expect(requestLabel({ category: 7 })).toBe("a social request");
    expect(requestLabel({ category: "  " })).toBe("a social request");
  });
  test("a well-formed tag or category still renders", () => {
    expect(requestLabel({ tags: ["board_games"] })).toBe("someone into board games");
    expect(requestLabel({ category: "tennis" })).toBe("a tennis request");
  });
});
