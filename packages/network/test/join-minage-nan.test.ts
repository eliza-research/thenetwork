import { describe, expect, test } from "vitest";
import { copyFor, NTWRK_BRAND } from "../src/copy.ts";

describe("joinAsk/invited minAge sanitisation", () => {
  const c = copyFor(NTWRK_BRAND);
  test("a broken minAge never prints verbatim in the age gate", () => {
    expect(c.joinAsk(Number.NaN)).toContain("You need to be 18 or older");
    expect(c.invited(18.5)).toContain("You need to be 18 or older");
    expect(c.joinAsk(-1)).toContain("You need to be 18 or older");
  });
  test("sane minimum ages print unchanged", () => {
    expect(c.joinAsk(13)).toContain("You need to be 13 or older");
    expect(c.invited(18)).toContain("You need to be 18 or older");
  });
});
