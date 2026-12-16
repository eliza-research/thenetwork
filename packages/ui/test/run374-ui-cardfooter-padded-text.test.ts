import { describe, expect, test } from "vitest";
import { cardFooterOf } from "../src/components/Card.tsx";

describe("ui-cardfooter-padded-text", () => {
  test("ui-cardfooter-padded-text", () => {
    expect(cardFooterOf("  Saved  ")).toBe("Saved");
    expect(cardFooterOf("Saved")).toBe("Saved"); expect(cardFooterOf("Sent")).toBe("Sent");
  });
});
