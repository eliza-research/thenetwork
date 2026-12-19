import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ConfigField } from "../src/components/console/ConfigField.tsx";

const view = (review?: string) => (
  <ConfigField control="AdminOnlyNote" phase="ConfigShown" matchingOn={false} canPress={false} canConfirm={false} onPress={() => {}} onConfirm={() => {}} review={review} />
);

describe("ConfigField review", () => {
  test("a blank review mode shows no empty Review line", () => {
    for (const review of ["", "   "]) {
      expect(renderToStaticMarkup(view(review))).not.toContain("Review:");
    }
  });
  test("a real review mode still shows, trimmed", () => {
    expect(renderToStaticMarkup(view("  manual  "))).toContain("Review: manual");
  });
});
