import { describe, expect, test } from "vitest";
import { requestColumns, requestSegmentOptions } from "../src/components/console/RequestRow.tsx";

describe("ui-request-columns-frozen", () => {
  test("ui-request-columns-frozen", () => {
    expect(Object.isFrozen(requestSegmentOptions)).toBe(true); expect(Object.isFrozen(requestSegmentOptions[0])).toBe(true); expect(Object.isFrozen(requestColumns)).toBe(true); expect(Object.isFrozen(requestColumns[0])).toBe(true);
    expect(requestSegmentOptions[0]!.value).toBe("OpenSegment"); expect(requestColumns[0]!.key).toBe("opened");
  });
});
