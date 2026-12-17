import { describe, expect, test } from "vitest";
import { blankTargetRel } from "../src/components/Link.tsx";

describe("ui-link-blank-target-rel", () => {
  test("ui-link-blank-target-rel", () => {
    expect(blankTargetRel("_blank", undefined)).toBe("noopener noreferrer");
    expect(blankTargetRel("_blank", "nofollow")).toBe("nofollow noopener noreferrer");
    expect(blankTargetRel("_blank", "noopener")).toBe("noopener noreferrer");
    expect(blankTargetRel("_blank", "  ")).toBe("noopener noreferrer");
    expect(blankTargetRel(undefined, "nofollow")).toBe("nofollow");
    expect(blankTargetRel("_blank", "opener")).toBe("noopener noreferrer");
    expect(blankTargetRel("_blank", "opener nofollow")).toBe("nofollow noopener noreferrer");
    expect(blankTargetRel("_BLANK", undefined)).toBe("noopener noreferrer");
    expect(blankTargetRel(" _blank ", undefined)).toBe("noopener noreferrer");
    expect(blankTargetRel(" _BLANK ", "nofollow")).toBe("nofollow noopener noreferrer");
    expect(blankTargetRel(" _self ", "nofollow")).toBe("nofollow");
  });
});
