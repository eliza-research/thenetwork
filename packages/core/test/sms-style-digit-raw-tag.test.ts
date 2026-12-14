import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations digit-leading raw tags", () => {
  test("flags the digit-leading canonical slugs like letter-leading ones", () => {
    expect(styleViolations("Into 420_friendly this weekend?")).toContain("raw_tag");
    expect(styleViolations("Into lifestyle:420_friendly this weekend?")).toContain("raw_tag");
    expect(styleViolations("A 3br_plus place nearby?")).toContain("raw_tag");
    expect(styleViolations("Into trail_running this weekend?")).toContain("raw_tag");
  });
  test("controls: dates, scores and plain words stay clean", () => {
    expect(styleViolations("Meet on 2026_12_25?")).toEqual([]);
    expect(styleViolations("The score was 3_2?")).toEqual([]);
    expect(styleViolations("Into trail running this weekend?")).toEqual([]);
  });
});
