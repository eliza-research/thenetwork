import { describe, expect, test } from "vitest";
import { FRIENDS_ACTIVITY, FRIENDS_ASK_QUESTIONS, FRIENDS_KIND_PHRASE } from "../src/packs/friendship/copy.ts";

describe("friends copy freeze", () => {
  test("copy tables are frozen", () => {
    for (const table of [FRIENDS_KIND_PHRASE, FRIENDS_ACTIVITY, FRIENDS_ASK_QUESTIONS]) {
      expect(Object.isFrozen(table)).toBe(true);
    }
    expect(() => (FRIENDS_ACTIVITY as { romance: string }).romance = "a date").toThrow();
    expect(FRIENDS_ACTIVITY.romance).toBe("meeting a few people nearby");
  });
});
