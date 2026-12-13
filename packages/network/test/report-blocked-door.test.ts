import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf blocked door", () => {
  test("blocked door or exit reads as unsafe", () => {
    expect(reportKindOf("he blocked the door")).toBe("unsafe");
    expect(reportKindOf("she blocked the exit")).toBe("unsafe");
    expect(reportKindOf("traffic blocked the road")).toBe("other");
  });
});
