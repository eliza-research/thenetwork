import { afterEach, describe, expect, it, vi } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

const answer = (enabledDomains: unknown, availableDomains: unknown) => () =>
  Promise.resolve(
    Response.json({ hasAccount: true, held: false, enabledDomains, availableDomains }),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readLanes domain spelling", () => {
  it("reads padded or capitalised domain names canonically and dedupes them", async () => {
    vi.stubGlobal("fetch", answer([" dating ", "Business", "DATING", "bogus"], ["friendship", " FRIENDSHIP ", "business"]));
    const result = await readLanes();
    expect(result.result).toBe("LoadMember");
    expect(result.enabledDomains).toEqual(["dating", "business"]);
    expect(result.availableDomains).toEqual(["friendship", "business"]);
  });

  it("keeps exact domain names and drops unknown or non-string entries", async () => {
    vi.stubGlobal("fetch", answer(["dating", 42, null, "  "], ["business"]));
    const result = await readLanes();
    expect(result.enabledDomains).toEqual(["dating"]);
    expect(result.availableDomains).toEqual(["business"]);
  });
});
