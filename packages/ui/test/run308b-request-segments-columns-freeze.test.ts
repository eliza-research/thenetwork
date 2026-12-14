import { describe, expect, test } from "vitest";
import { requestColumns, requestSegmentOptions } from "../src/components/console/RequestRow.tsx";

describe("console request segments/columns", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(requestSegmentOptions)).toBe(true);
    expect(Object.isFrozen(requestColumns)).toBe(true);
  });
});
