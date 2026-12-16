import { describe, expect, test } from "vitest";
import { handoffButtonOf } from "../src/components/UpdateHandoffView.tsx";

describe("ui-updatehandoff-padded-button", () => {
  test("ui-updatehandoff-padded-button", () => {
    expect(handoffButtonOf({ href: "  https://example.com/update  ", label: "  Open update  " })).toEqual({ href: "https://example.com/update", label: "Open update" });
    expect(handoffButtonOf({ href: "/update", label: "Open update" })).toEqual({ href: "/update", label: "Open update" });
  });
});
