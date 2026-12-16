import { describe, expect, test } from "vitest";
import { linkLabelOf } from "../src/components/Link.tsx";

describe("ui-link-padded-label", () => {
  test("ui-link-padded-label", () => {
    expect(linkLabelOf("  Details  ")).toBe("Details");
    expect(linkLabelOf("Details")).toBe("Details"); expect(linkLabelOf("History")).toBe("History");
  });
});
