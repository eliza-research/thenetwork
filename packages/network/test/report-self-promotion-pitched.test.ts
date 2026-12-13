import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf self-promotion tails", () => {
  test("pitching without a me/us object reads as self-promotion", () => {
    for (const s of ["he pitched his startup all night", "she promoted her business", "he kept promoting his course", "he pitched me his startup"]) {
      expect(reportKindOf(s), s).toBe("self_promotion");
    }
  });
  test("controls: a tent pitch and a job promotion are not self-promotion", () => {
    expect(reportKindOf("he pitched a tent by the lake")).toBe("other");
    expect(reportKindOf("she was promoted at work")).toBe("other");
  });
});
