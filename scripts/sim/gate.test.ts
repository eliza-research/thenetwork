import { describe, expect as vitestExpect, test } from "vitest";
import { expect } from "./gate.ts";

describe("sim gate expect().toMatch", () => {
  test("a reused global regex matches the same input every time", () => {
    const pattern = /pass/g;
    expect("pass").toMatch(pattern);
    expect("pass").toMatch(pattern);
    vitestExpect(pattern.lastIndex).toBe(0);
  });

  test("a reused sticky regex matches from the start every time", () => {
    const pattern = /pass/y;
    expect("pass").toMatch(pattern);
    expect("pass").toMatch(pattern);
    expect("pass").not.toMatch(/fail/gy);
    expect("pass").not.toMatch(/fail/gy);
  });
});
