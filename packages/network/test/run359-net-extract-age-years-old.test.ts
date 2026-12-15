import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-age-years-old", () => {
  test("net-extract-age-years-old", () => {
    expect(validateUnderstood({ selfAge: "34 years old" }).selfAge).toBe(34);
  });
});
