import { describe, expect, test } from "vitest";
import { spelledPhone } from "../src/relay.ts";

describe("spelledPhone fullwidth forms", () => {
  test("fullwidth digits and fullwidth digit words count as a phone run", () => {
    expect(spelledPhone("call \uFF15\uFF15\uFF15\uFF11\uFF12\uFF13\uFF14 tonight")).toBe(true);
    expect(spelledPhone("call \uFF46\uFF49\uFF56\uFF45 \uFF46\uFF49\uFF56\uFF45 \uFF46\uFF49\uFF56\uFF45 \uFF11\uFF12\uFF13\uFF14")).toBe(true);
    expect(spelledPhone("call 555\uFF11\uFF12\uFF13\uFF14 tonight")).toBe(true);
  });
  test("short runs and clock times stay clean", () => {
    expect(spelledPhone("call \uFF15\uFF15\uFF15 tonight")).toBe(false);
    expect(spelledPhone("meet at 7:30 tonight")).toBe(false);
    expect(spelledPhone("call five five five one two three four")).toBe(true);
  });
});
