import { describe, expect, it } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("outputLeaks own-app www hosts", () => {
  it("allows a www first-party link like the bare domain", () => {
    expect(outputLeaks("Join at https://www.slop.date/join today")).toEqual([]);
    expect(outputLeaks("See https://www.ntwrk.party/privacy for details")).toEqual([]);
  });
  it("allows the bare domain and refuses other subdomains", () => {
    expect(outputLeaks("Join at https://slop.date/join today")).toEqual([]);
    expect(outputLeaks("Join at https://evil.slop.date/join today").length).toBeGreaterThan(0);
    expect(outputLeaks("Join at https://www.slop.date.evil.test/join today").length).toBeGreaterThan(0);
  });
});
