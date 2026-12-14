import { describe, expect, test } from "vitest";
import { maskPhone } from "../src/api/join.ts";

describe("ui-maskphone-short", () => {
  test("ui-maskphone-short", () => {
    expect(maskPhone("1234")).toBe("(•••) •••-••••");
    expect(maskPhone("+12125550147")).toBe("(•••) •••-0147");
  });
});
