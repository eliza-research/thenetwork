import { describe, expect, test } from "vitest";
import { parseJoinText } from "../service/service.ts";

describe("join name capitalization", () => {
  test("keeps a mixed-case first name as typed", () => {
    for (const name of ["McDonald", "O'Brien", "JoAnn", "DeAndre", "Mary-Kate"]) {
      expect(parseJoinText(`${name}, 29`, [], true, 20261214)).toEqual({ age: 29, name });
    }
  });

  test("title-cases a name typed all-lower or all-upper", () => {
    expect(parseJoinText("sam, 29", [], true, 20261214)).toEqual({ age: 29, name: "Sam" });
    expect(parseJoinText("SAM, 29", [], true, 20261214)).toEqual({ age: 29, name: "Sam" });
    expect(parseJoinText("o'brien, 29", [], true, 20261214)).toEqual({ age: 29, name: "O'Brien" });
    expect(parseJoinText("mary-kate, 29", [], true, 20261214)).toEqual({ age: 29, name: "Mary-Kate" });
  });
});
