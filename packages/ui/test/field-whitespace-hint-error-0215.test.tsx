import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Field } from "../src/components/Field.tsx";
import { Input } from "../src/components/Input.tsx";

describe("Field", () => {
  test("a whitespace hint and error neither describe nor refuse the control", () => {
    const html = renderToStaticMarkup(
      <Field label="Phone" description="  " error="   " controlId="phone">
        <Input />
      </Field>,
    );
    expect(html).not.toContain("phone-description");
    expect(html).not.toContain("phone-error");
    expect(html).not.toContain("aria-describedby");
    expect(html).not.toContain("aria-invalid");
  });

  test("a real error still refuses and describes the control", () => {
    const html = renderToStaticMarkup(
      <Field label="Phone" error="That number is too short." controlId="phone">
        <Input />
      </Field>,
    );
    expect(html).toContain('aria-describedby="phone-error"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("That number is too short.");
  });
});
