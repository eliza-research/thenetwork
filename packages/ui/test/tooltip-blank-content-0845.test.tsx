import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Tooltip } from "../src/components/Tooltip.tsx";

describe("Tooltip blank content", () => {
  test("blank content renders the control alone, with no hint wrapper", () => {
    for (const content of ["   ", "", null, false, [" ", null]]) {
      const html = renderToStaticMarkup(<Tooltip content={content}><button type="button">Help</button></Tooltip>);
      expect(html).toBe('<button type="button">Help</button>');
    }
  });
  test("real content still wraps the control", () => {
    const html = renderToStaticMarkup(<Tooltip content="More detail"><button type="button">Help</button></Tooltip>);
    expect(html).toContain("Help");
    expect(html).not.toBe('<button type="button">Help</button>');
  });
});
