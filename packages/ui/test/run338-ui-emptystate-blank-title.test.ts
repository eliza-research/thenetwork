import { describe, expect, test } from "vitest";
import { EmptyState } from "../src/components/EmptyState.tsx";

describe("ui-emptystate-blank-title", () => {
  test("ui-emptystate-blank-title", () => {
    expect(JSON.stringify(EmptyState({ title: "   " }))).toContain("Nothing to show yet.");
    expect(JSON.stringify(EmptyState({ title: "No photos yet" }))).toContain("No photos yet");
  });
});
