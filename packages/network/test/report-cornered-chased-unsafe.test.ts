import { describe, expect, it } from "vitest";
import { reportKindOf, URGENT_REPORTS } from "../src/reports.ts";

describe("cornered, chased and blocked-exit unsafe report", () => {
  it("reads cornered, chased and a blocked exit as unsafe like followed or stalked", () => {
    expect(reportKindOf("he cornered me by the door")).toBe("unsafe");
    expect(reportKindOf("she chased me down the street")).toBe("unsafe");
    expect(reportKindOf("he blocked the door so I could not leave")).toBe("unsafe");
    expect(reportKindOf("he blocked the exit")).toBe("unsafe");
    expect(reportKindOf("he followed me")).toBe("unsafe");
    expect(URGENT_REPORTS.has(reportKindOf("he cornered me"))).toBe(true);
  });

  it("keeps a social block and a denial out of the unsafe kind", () => {
    expect(reportKindOf("he blocked me on the app")).toBe("other");
    expect(reportKindOf("he never cornered me")).toBe("other");
    expect(reportKindOf("she never chased me")).toBe("other");
  });
});
