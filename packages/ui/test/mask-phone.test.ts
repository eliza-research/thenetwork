import { describe, expect, test } from "vitest";
import { maskPhone } from "../src/api/join.ts";

describe("maskPhone", () => {
  test("a real number shows only its last four digits, however it is spelled", () => {
    expect(maskPhone("+12125550101")).toBe("(•••) •••-0101");
    expect(maskPhone("212-555-0101")).toBe("(•••) •••-0101");
    expect(maskPhone("+12125550101 ")).toBe("(•••) •••-0101");
  });

  test("a short or malformed value is masked whole, never echoed", () => {
    for (const raw of ["0101", "123", "", "ext. 0101"]) {
      expect(maskPhone(raw)).toBe("(•••) •••-••••");
    }
  });
});
