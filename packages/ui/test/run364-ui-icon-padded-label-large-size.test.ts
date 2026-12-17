import { describe, expect, test } from "vitest";
import { iconLabel, iconSize } from "../src/components/Icon.tsx";

describe("ui-icon-padded-label-large-size", () => {
  test("ui-icon-padded-label-large-size", () => {
    expect(iconLabel(" Next ")).toBe("Next");
    expect(iconLabel("   ")).toBeUndefined();
    expect(iconLabel(undefined)).toBeUndefined();
    expect(iconSize("large")).toBe("lg");
    expect(iconSize("small")).toBe("sm");
    expect(iconSize("md")).toBe("md");
    expect(iconSize(undefined)).toBe("md");
    expect(iconSize(" Large ")).toBe("lg");
    expect(iconSize("LARGE")).toBe("lg");
    expect(iconSize(" Small ")).toBe("sm");
    expect(iconSize(null)).toBe("md");
    expect(iconSize("huge")).toBe("md");
  });
});
