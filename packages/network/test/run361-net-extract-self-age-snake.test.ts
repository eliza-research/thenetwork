import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-self-age-snake", () => {
  test("net-extract-self-age-snake", () => {
    expect(validateUnderstood({ self_age: 34 }).selfAge).toBe(34);
  });
});
