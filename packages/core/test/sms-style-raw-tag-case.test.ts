import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations raw_tag case", () => {
  it("flags upper-case and mixed-case raw tags", () => {
    expect(styleViolations("Into TRAIL_RUNNING this weekend?")).toContain("raw_tag");
    expect(styleViolations("Into Trail_Running this weekend?")).toContain("raw_tag");
    expect(styleViolations("Into trail_running this weekend?")).toContain("raw_tag");
  });
  it("controls: plain words stay clean", () => {
    expect(styleViolations("Into trail running this weekend?")).toEqual([]);
  });
});
