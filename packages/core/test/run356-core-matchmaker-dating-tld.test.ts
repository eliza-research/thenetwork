import { describe, expect, test } from "vitest";
import { containsUrlOrBrandSpam } from "../src/externalMatchmaker.ts";

describe("core-matchmaker-dating-tld", () => {
  test("core-matchmaker-dating-tld", () => {
    { expect(containsUrlOrBrandSpam("meet at singles dot dating")).toBe(true); expect(containsUrlOrBrandSpam("see maya dot singles")).toBe(true); }
    { expect(containsUrlOrBrandSpam("dating is fun in this city")).toBe(false); expect(containsUrlOrBrandSpam("see maya dot com")).toBe(true); }
  });
});
