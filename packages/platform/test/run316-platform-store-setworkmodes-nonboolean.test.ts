import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-setworkmodes-nonboolean", () => {
  test("platform-store-setworkmodes-nonboolean", () => {
    const s = new MemoryPeopleStore();
    await expect(s.setWorkModes({ personId: "p1", modes: { jobsSeeking: "yes" as never }, at: 1 })).rejects.toThrow();
  });
});
