import { describe, expect, test } from "vitest";
import { TAG_RELATIONS } from "../src/tags/relations.ts";

describe("TAG_RELATIONS freeze", () => {
  test("the relations and their edges are frozen", () => {
    expect(Object.isFrozen(TAG_RELATIONS)).toBe(true);
    expect(Object.isFrozen(TAG_RELATIONS[0])).toBe(true);
    expect(() => (TAG_RELATIONS[0] as { kind: string }).kind = "complements").toThrow();
    expect(TAG_RELATIONS[0]!.kind).toBe("broader");
  });
});
