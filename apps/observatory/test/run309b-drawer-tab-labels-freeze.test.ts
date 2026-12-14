import { describe, expect, test } from "vitest";
import { TAB_LABEL } from "../web/drawer.tsx";

describe("drawer tab labels", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TAB_LABEL)).toBe(true);
  });
});
