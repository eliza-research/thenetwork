import { describe, expect, test } from "vitest";
import { createPublicApi, parseCookies } from "../src/api.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-parsecookies-quoted", () => {
  test("platform-parsecookies-quoted", () => {
    expect(parseCookies('sid="abc123"').get("sid")).toBe("abc123");
  });
});
