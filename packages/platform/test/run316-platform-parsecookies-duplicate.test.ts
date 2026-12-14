import { describe, expect, test } from "vitest";
import { createPublicApi, parseCookies } from "../src/api.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-parsecookies-duplicate", () => {
  test("platform-parsecookies-duplicate", () => {
    expect(parseCookies("sid=first; sid=second").get("sid")).toBe("first");
  });
});
