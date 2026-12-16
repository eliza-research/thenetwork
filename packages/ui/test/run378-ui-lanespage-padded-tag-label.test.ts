import { describe, expect, test } from "vitest";
import { formatTagLabel } from "../src/components/LanesPageView.tsx";

describe("ui-lanespage-padded-tag-label", () => {
  test("ui-lanespage-padded-tag-label", () => {
    expect(formatTagLabel("  interest:hiking  ")).toBe("Hiking"); expect(formatTagLabel("  custom:board_games  ")).toBe("Board games");
    expect(formatTagLabel("   ")).toBe(""); expect(formatTagLabel("interest:hiking")).toBe("Hiking");
  });
});
