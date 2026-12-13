import { describe, expect, test } from "vitest";
import { resolveKnownArea } from "../src/extract.ts";

describe("resolveKnownArea abbreviation period", () => {
  test("a period after St does not hide the area", () => {
    expect(resolveKnownArea("St. Albans")).toBe(resolveKnownArea("St Albans"));
    expect(resolveKnownArea("St. Albans")).toBeDefined();
    expect(resolveKnownArea("Williamsburg")).toBe("Williamsburg");
  });
});
