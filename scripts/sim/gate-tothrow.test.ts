import { describe, expect as vitestExpect, it } from "vitest";
import { expect } from "./gate.ts";

describe("sim gate expect toThrow", () => {
  it("a non-function does not pass toThrow by failing to be called", () => {
    vitestExpect(() => expect(5).toThrow()).toThrow();
    vitestExpect(() => expect("abc").not.toThrow()).not.toThrow();
    vitestExpect(() => expect(() => { throw new Error("boom"); }).toThrow()).not.toThrow();
  });
});
