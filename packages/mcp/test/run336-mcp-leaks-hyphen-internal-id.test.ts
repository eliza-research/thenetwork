import { describe, expect, test } from "vitest";
import { INTERNAL_ID, outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-hyphen-internal-id", () => {
  test("mcp-leaks-hyphen-internal-id", () => {
    expect(INTERNAL_ID.test("mem-abc123")).toBe(true);
    expect(outputLeaks("the member mem-abc123 replied")).toContain("internal_id");
    expect(outputLeaks("the member replied warmly")).not.toContain("internal_id"); for (const phrase of ["ex-boyfriend", "plan-ahead", "tag-team", "iso-8601", "ban-hammer", "gig-worker"]) expect(outputLeaks(`the ${phrase} replied`)).not.toContain("internal_id"); expect(INTERNAL_ID.test("mem_abc123")).toBe(true);
  });
});
