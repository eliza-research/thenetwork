import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

describe("extractProfile evenings", () => {
  test("plain evening availability reads as open", () => {
    expect(extractProfile("evenings are free").eveningsOpen).toBe(true);
    expect(extractProfile("free in the evenings").eveningsOpen).toBe(true);
    expect(extractProfile("evenings are usually free").eveningsOpen).toBe(true);
  });
  test("tight evenings still read as closed", () => {
    expect(extractProfile("evenings are tight").eveningsOpen).toBe(false);
  });
});
