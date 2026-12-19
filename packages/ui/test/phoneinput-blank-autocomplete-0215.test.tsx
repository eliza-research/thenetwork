import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { PhoneInput } from "../src/components/PhoneInput.tsx";

describe("PhoneInput", () => {
  test("a blank autoComplete falls back to tel", () => {
    const html = renderToStaticMarkup(<PhoneInput aria-label="Phone" autoComplete="  " />);
    expect(html).toContain('autocomplete="tel"');
  });

  test("an explicit autoComplete is kept", () => {
    const html = renderToStaticMarkup(<PhoneInput aria-label="Phone" autoComplete="tel-national" />);
    expect(html).toContain('autocomplete="tel-national"');
  });
});
