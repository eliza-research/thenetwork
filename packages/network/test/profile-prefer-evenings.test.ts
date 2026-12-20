import { expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

test("prefer evenings reads as evenings open", () => {
  for (const reply of [
    "I prefer evenings",
    "prefer evenings",
    "evenings are best for me",
    "evenings are best",
  ]) {
    expect(extractProfile(reply).eveningsOpen, reply).toBe(true);
  }
  expect(extractProfile("evenings work for me").eveningsOpen).toBe(true);
  expect(extractProfile("my sister prefers evenings").eveningsOpen).toBeUndefined();
  expect(extractProfile("I don't prefer evenings").eveningsOpen).toBeUndefined();
  expect(extractProfile("evenings don't work for me").eveningsOpen).toBe(false);
});
