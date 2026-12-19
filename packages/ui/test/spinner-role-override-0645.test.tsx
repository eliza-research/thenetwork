import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Spinner } from "../src/components/Spinner.tsx";

describe("Spinner role", () => {
  test("a caller role or aria-label does not replace the status announcement", () => {
    const html = renderToStaticMarkup(<Spinner label="Loading cases" role="img" aria-label="   " />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Loading cases"');
    expect(html).not.toContain('role="img"');
  });
  test("the default label still shows", () => {
    expect(renderToStaticMarkup(<Spinner />)).toContain('aria-label="Loading"');
  });
});
