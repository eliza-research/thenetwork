import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("CONNECTION gerund and hyphen forms", () => {
  test("introducing, connecting, pairing and group-chat read as connection copy", () => {
    for (const text of ["introducing you to Sam", "connecting you with Sam", "pairing you with Sam",
      "matching you with Sam", "a group-chat with Sam", "introduce you to Sam", "group chat with Sam"]) {
      expect(CONNECTION.test(text), text).toBe(true);
    }
  });

  test("non-connection copy stays unmatched", () => {
    for (const text of ["introducing the new menu", "pairing wine with dinner", "the group chatted"]) {
      expect(CONNECTION.test(text), text).toBe(false);
    }
  });
});
