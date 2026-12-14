import { describe, expect, test } from "vitest";
import { paginateCorpList } from "../src/corp-helpers.ts";

describe("paginateCorpList", () => {
  test("a limit of zero falls back to the default page size, not a one-item page", () => {
    const items = Array.from({ length: 60 }, (_, i) => i);
    const zero = paginateCorpList(items, new URL("http://127.0.0.1/mock/corp/x?limit=0"));
    expect(zero.limit).toBe(50);
    expect(zero.items).toHaveLength(50);
    expect(zero.hasMore).toBe(true);
    const two = paginateCorpList(items, new URL("http://127.0.0.1/mock/corp/x?limit=2"));
    expect(two.items).toEqual([0, 1]);
    expect(two.nextCursor).toBe("c_2");
  });
});
