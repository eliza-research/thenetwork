import { expect, test } from "vitest";
import { signature } from "../src/coins.ts";

test("the same member listed twice signs the same group as listed once", () => {
  expect(signature(["b", "a", "b"])).toBe(signature(["a", "b"]));
  expect(signature(["a", "a"])).toBe("a");
});
