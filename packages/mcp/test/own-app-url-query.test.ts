import { describe, expect, it } from "vitest";
import { outputLeaks } from "../src/leaks.ts";
describe("outputLeaks own-app URLs", () => {
  it("allows a query string but still screens contact details inside it", () => {
    expect(outputLeaks("Join at https://peon.biz/join?ref=abc today")).toEqual([]);
    expect(outputLeaks("Join at https://peon.biz/join?phone=2125550101 today").length).toBeGreaterThan(0);
  });
});
