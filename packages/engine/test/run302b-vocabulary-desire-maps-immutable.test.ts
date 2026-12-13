import { describe, expect, test } from "vitest";
import { allDesireById, desireById } from "../src/packs/network/vocabulary.ts";

describe("desire lookup maps are immutable", () => {
  test("desires cannot be removed or rewritten through the exports", () => {
    const id = [...desireById.keys()][0]!;
    expect(() => (desireById as Map<string, unknown>).delete(id)).toThrow();
    expect(desireById.get(id)?.id).toBe(id);
    const allId = [...allDesireById.keys()][0]!;
    expect(() => (allDesireById as Map<string, unknown>).set(allId, undefined)).toThrow();
    expect(allDesireById.get(allId)?.id).toBe(allId);
  });
});
