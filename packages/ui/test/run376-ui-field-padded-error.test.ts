import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Field, fieldErrorOf } from "../src/components/Field.tsx";

describe("ui-field-padded-error", () => {
  test("ui-field-padded-error", () => {
    expect(fieldErrorOf("  That number did not work  ")).toBe("That number did not work"); expect(renderToStaticMarkup(createElement(Field, { label: "Phone", controlId: "phone", error: "  That number did not work  " }, createElement("input", { id: "phone" })))).toContain(">That number did not work</p>");
    expect(fieldErrorOf("   ")).toBeUndefined(); expect(renderToStaticMarkup(createElement(Field, { label: "Phone", controlId: "phone", error: "   " }, createElement("input", { id: "phone" })))).not.toContain("aria-invalid");
  });
});
