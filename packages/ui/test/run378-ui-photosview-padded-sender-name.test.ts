import { describe, expect, test } from "vitest";
import { senderNameOf } from "../src/components/PhotosViewPageView.tsx";

describe("ui-photosview-padded-sender-name", () => {
  test("ui-photosview-padded-sender-name", () => {
    expect(senderNameOf("  Sam  ")).toBe("Sam");
    expect(senderNameOf("   ")).toBe("Someone"); expect(senderNameOf("Sam")).toBe("Sam");
  });
});
