import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
describe("extractTagsDeterministic offering forms", () => {
  test("available to and can help read as offers", () => {
    const ctx = { lane: "Gig", isMinor: false } as const;
    expect(extractTagsDeterministic("available to help with moving help", ctx).tags.find(t => t.tagId === "service_type:moving_help")?.polarity).toBe("offers");
    expect(extractTagsDeterministic("can help with moving help", ctx).tags.find(t => t.tagId === "service_type:moving_help")?.polarity).toBe("offers");
  });
});
