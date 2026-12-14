import { describe, expect, test } from "vitest";
import { spelledPhone } from "../src/relay.ts";

describe("eng-spelled-phone-constructor", () => {
  test("eng-spelled-phone-constructor", () => {
    expect(spelledPhone("constructor constructor constructor constructor constructor constructor constructor")).toBe(false);
    expect(spelledPhone("five five five one two three four")).toBe(true);
  });
});
