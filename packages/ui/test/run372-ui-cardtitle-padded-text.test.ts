import { describe, expect, test } from "vitest";
import { cardTitleOf } from "../src/components/Card.tsx";

describe("ui-cardtitle-padded-text", () => {
  test("ui-cardtitle-padded-text", () => {
    expect(cardTitleOf("  Members  ")).toBe("Members");
    expect(cardTitleOf("Members")).toBe("Members"); expect(cardTitleOf("Cases")).toBe("Cases");
  });
});
