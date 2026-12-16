import { describe, expect, test } from "vitest";
import { notFoundHrefOf, notFoundNameOf } from "../src/components/NotFoundView.tsx";

describe("ui-notfound-padded-name-href", () => {
  test("ui-notfound-padded-name-href", () => {
    expect(notFoundNameOf("  peon.biz  ")).toBe("peon.biz"); expect(notFoundHrefOf("  /join  ")).toBe("/join");
    expect(notFoundNameOf("   ")).toBe("home"); expect(notFoundHrefOf("   ")).toBe("/"); expect(notFoundNameOf("peon.biz")).toBe("peon.biz");
  });
});
