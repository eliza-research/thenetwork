import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("report kept dming", () => {
  test("kept DMing me is harassment", () => {
    expect(reportKindOf("He kept DMing me")).toBe("harassment");
    expect(reportKindOf("He kept texting me")).toBe("harassment");
  });
});
