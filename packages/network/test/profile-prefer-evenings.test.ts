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
  expect(extractProfile("For my sister, evenings are best.").eveningsOpen).toBeUndefined();
  expect(extractProfile("I prefer evenings, but I'm only free during the day.").eveningsOpen).toBe(false);
  expect(extractProfile("Evenings preferred.").eveningsOpen).toBe(true);
  expect(extractProfile("Evenings work best.").eveningsOpen).toBe(true);
  expect(extractProfile("Best in the evenings.").eveningsOpen).toBe(true);
});
