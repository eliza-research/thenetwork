import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf someone else photos", () => {
  test("someone else's photos read as lying", () => {
    expect(reportKindOf("he used someone else's photos")).toBe("lying");
    expect(reportKindOf("using another person's pictures")).toBe("lying");
    expect(reportKindOf("he used his own photos")).toBe("other");
  });
});
