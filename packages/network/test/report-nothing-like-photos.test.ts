import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("report nothing like photos", () => {
  test("looked nothing like his/her photos is lying", () => {
    expect(reportKindOf("He looked nothing like his photos")).toBe("lying");
    expect(reportKindOf("She looked nothing like her pics")).toBe("lying");
    expect(reportKindOf("He lied about his age")).toBe("lying");
  });
});
