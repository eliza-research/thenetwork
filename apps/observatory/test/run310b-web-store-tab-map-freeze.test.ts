import { describe, expect, test } from "vitest";
import { BOROUGHS, STORE_TAB } from "../web/store.ts";

describe("observatory web store tab map and boroughs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(BOROUGHS)).toBe(true);
    expect(Object.isFrozen(STORE_TAB)).toBe(true);
  });
});
