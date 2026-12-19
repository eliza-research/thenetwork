import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Field } from "../src/components/Field.tsx";
import { Input } from "../src/components/Input.tsx";

describe("Field", () => {
  test("a blank controlId uses the generated id for the label and the control", () => {
    const html = renderToStaticMarkup(
      <Field label="Name" controlId="  ">
        <Input />
      </Field>,
    );
    const inputId = /<input[^>]* id="([^"]+)"/.exec(html)?.[1];
    expect(inputId).toBeTruthy();
    expect(inputId?.trim()).toBe(inputId);
    expect(html).toContain(`for="${inputId}"`);
  });

  test("a given controlId is kept", () => {
    const html = renderToStaticMarkup(
      <Field label="Name" controlId="member-name">
        <Input />
      </Field>,
    );
    expect(html).toContain('id="member-name"');
    expect(html).toContain('for="member-name"');
  });
});
