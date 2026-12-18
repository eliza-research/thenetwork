import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

const host = defaultApps().ntwrk;

describe("checkArgs manage_domains", () => {
  test("a domain named for both enable and disable is refused", () => {
    expect(checkArgs("manage_domains", { enable: ["dating"], disable: ["dating"] }, [], host).ok).toBe(false);
    expect(checkArgs("manage_domains", { enable: ["dating", "business"], disable: ["friendship", "dating"] }, [], host).ok).toBe(false);
  });

  test("disjoint enable and disable lists still pass", () => {
    expect(checkArgs("manage_domains", { enable: ["dating"], disable: ["business"] }, [], host).ok).toBe(true);
    expect(checkArgs("manage_domains", { enable: ["dating", "dating"] }, [], host).ok).toBe(true);
    expect(checkArgs("manage_domains", { disable: ["dating"] }, [], host).ok).toBe(true);
  });
});
