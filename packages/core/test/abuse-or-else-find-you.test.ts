import { describe, expect, test } from "vitest";
import { hasOrElseThreat } from "../src/abuse.ts";
describe("hasOrElseThreat find you", () => {
  test("find you and ruin your life read as threats", () => {
    expect(hasOrElseThreat("answer me or else I'll find you")).toBe(true);
    expect(hasOrElseThreat("reply now or else I will ruin your life")).toBe(true);
    expect(hasOrElseThreat("answer me or else I'll find you a seat")).toBe(false);
  });
});
