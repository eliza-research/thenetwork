import { describe, expect, test } from "vitest";
import { PROXY_HEADERS } from "../src/proxy.ts";

describe("proxy headers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PROXY_HEADERS)).toBe(true);
  });
});
