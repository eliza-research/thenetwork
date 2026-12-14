import { describe, expect, test } from "vitest";
import { isMemberActive } from "../web/store.ts";

const member = (state: string, joined = true) => ({ joined, state }) as never;

describe("isMemberActive state case variants", () => {
  test("a capitalised or padded inactive state is not active", () => {
    expect(isMemberActive(member("OPTED_OUT"))).toBe(false);
    expect(isMemberActive(member("Paused"))).toBe(false);
    expect(isMemberActive(member(" not_joined "))).toBe(false);
  });

  test("the plain states keep their reading", () => {
    expect(isMemberActive(member("active"))).toBe(true);
    expect(isMemberActive(member("opted_out"))).toBe(false);
    expect(isMemberActive(member("paused"))).toBe(false);
    expect(isMemberActive(member("active", false))).toBe(false);
  });
});
