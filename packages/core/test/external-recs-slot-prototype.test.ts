import { describe, expect, test } from "vitest";
import { rankExternalRecs } from "../src/externalRecs.ts";

describe("free-slot parsing", () => {
  test("a slot named like an Object.prototype member is ignored", () => {
    const ctx = { city: "nyc" as const, age: 30 };
    expect(rankExternalRecs([], { ...ctx, freeSlots: ["constructor"] }, 0)).toEqual([]);
    expect(rankExternalRecs([], { ...ctx, freeSlots: ["fri constructor"] }, 0)).toEqual([]);
    expect(rankExternalRecs([], { ...ctx, freeSlots: ["fri am"] }, 0)).toEqual([]);
  });
});
