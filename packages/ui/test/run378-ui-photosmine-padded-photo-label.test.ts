import { describe, expect, test } from "vitest";
import { captionOf } from "../src/components/PhotosMinePageView.tsx";

describe("ui-photosmine-padded-photo-label", () => {
  test("ui-photosmine-padded-photo-label", () => {
    expect(captionOf({ n: 1, label: "  Beach day  ", addedOn: "2026-12-01" } as never)).toContain('1 "Beach day"');
    expect(captionOf({ n: 1, label: "   ", addedOn: "2026-12-01" } as never)).not.toContain('"'); expect(captionOf({ n: 2, label: null, addedOn: "2026-12-01" } as never)).toContain("2 ·");
  });
});
