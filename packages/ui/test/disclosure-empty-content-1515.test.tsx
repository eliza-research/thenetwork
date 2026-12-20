import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Disclosure } from "../src/components/Disclosure.tsx";

describe("Disclosure with nothing inside", () => {
  test("shows its summary as text, not a button", () => {
    const html = renderToStaticMarkup(<Disclosure summary="Why this matched" />);
    expect(html).toContain("Why this matched");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("aria-expanded");
  });

  test("whitespace-only content is nothing inside", () => {
    const html = renderToStaticMarkup(<Disclosure summary="Why this matched">   </Disclosure>);
    expect(html).not.toContain("<button");
  });

  test("real content still gets its button", () => {
    const html = renderToStaticMarkup(<Disclosure summary="Why this matched">Shared interests.</Disclosure>);
    expect(html).toContain("<button");
    expect(html).toContain("Why this matched");
  });
});
