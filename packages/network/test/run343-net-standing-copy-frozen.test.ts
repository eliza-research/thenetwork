import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("net-standing-copy-frozen", () => {
  test("net-standing-copy-frozen", () => {
    expect(Object.isFrozen(STANDING_COPY)).toBe(true);
    expect(STANDING_COPY.listEmpty("friends.help")).toContain("Nothing is active");
  });
});
