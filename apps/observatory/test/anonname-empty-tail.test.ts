import { describe, expect, test } from "vitest";
import { anonName } from "../src/shape.ts";

describe("anonName empty tail", () => {
  test("separator-only and empty ids do not leak an id fragment", () => {
    expect(anonName("member-")).toBe("Member unknown");
    expect(anonName("")).toBe("Member unknown");
    expect(anonName("member-12345")).toBe("Member 2345");
  });
});
