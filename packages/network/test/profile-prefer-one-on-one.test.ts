import { describe, expect, it } from "vitest";
import { extractProfile } from "../src/classify.ts";

describe("profile prefer one-on-one", () => {
  it("reads a one-on-one preference as groups false", () => {
    expect(extractProfile("I prefer one-on-one").groups).toBe(false);
    expect(extractProfile("one-on-one is best for me").groups).toBe(false);
    expect(extractProfile("I like one on one meetings").groups).toBe(false);
    expect(extractProfile("I prefer small groups").groups).toBe(true);
  });

  it("does not read a negated or past one-on-one form as a preference", () => {
    expect(extractProfile("I don't prefer one-on-one").groups).toBeUndefined();
    expect(extractProfile("I met her one-on-one yesterday").groups).toBeUndefined();
  });
});
