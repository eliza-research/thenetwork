import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";
describe("extractCofounderDetails in search of", () => {
  test("in search of states a seeking role, not an own role", () => {
    expect(extractCofounderDetails("in search of a technical cofounder")).toEqual({ seekingRole: "technical" });
    expect(extractCofounderDetails("I'm a technical cofounder").role).toBe("technical");
  });
});
