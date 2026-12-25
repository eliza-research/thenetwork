import { describe, expect, test } from "vitest";
import { resolveConsent } from "../src/consent.ts";

const event = (state: string, at: number) => ({ state, at }) as never;

describe("resolveConsent state case variants", () => {
  test("a capitalised or padded state keeps its consent reading", () => {
    expect(resolveConsent({ global: event("OPTED_OUT", 1) })).toBe("opted_out");
    expect(resolveConsent({ global: event(" Opted_Out ", 1) })).toBe("opted_out");
    expect(resolveConsent({ app: event("OPTED_IN", 2), global: event("opted_out", 1) })).toBe("opted_in");
    expect(resolveConsent({ app: event("OPTED_IN", 1), global: event("OPTED_OUT", 2) })).toBe("opted_out");
    expect(resolveConsent({ app: event("Opted_Out", 2) })).toBe("opted_out");
  });

  test("the plain states and no event keep their reading", () => {
    expect(resolveConsent({ global: event("opted_out", 1) })).toBe("opted_out");
    expect(resolveConsent({ app: event("opted_in", 2), global: event("opted_out", 1) })).toBe("opted_in");
    expect(resolveConsent({ app: event("opted_in", 1), global: event("opted_out", 2) })).toBe("opted_out");
    expect(resolveConsent({})).toBeUndefined();
    expect(resolveConsent({ app: event("pending", 2) })).toBeUndefined();
  });
});
