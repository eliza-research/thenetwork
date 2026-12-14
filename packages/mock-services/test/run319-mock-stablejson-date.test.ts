import { describe, expect, test } from "vitest";
import { stableJsonStringify } from "../src/http-helpers.ts";

describe("mock-stablejson-date", () => {
  test("mock-stablejson-date", () => {
    expect(stableJsonStringify({ at: new Date(0) })).toBe("{\"at\":\"1970-01-01T00:00:00.000Z\"}");
    expect(stableJsonStringify({ at: new Date(NaN) })).toBe("{\"at\":null}");
  });
});
