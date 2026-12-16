import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Alert } from "../src/components/Alert.tsx";

describe("ui-alert-padded-variant", () => {
  test("ui-alert-padded-variant", () => {
    const warn = renderToStaticMarkup(createElement(Alert, { variant: " warn " as never }, "Careful"));
    expect(warn).toContain('role="alert"');
    expect(warn).toContain("border-warn");
    const destructive = renderToStaticMarkup(createElement(Alert, { variant: "DESTRUCTIVE" as never }, "Stop"));
    expect(destructive).toContain('role="alert"');
    expect(destructive).toContain("border-destructive");
    const info = renderToStaticMarkup(createElement(Alert, { variant: " info " as never }, "Note"));
    expect(info).toContain('role="status"');
    const unknown = renderToStaticMarkup(createElement(Alert, { variant: "loud" as never }, "Note"));
    expect(unknown).toContain('role="status"');
    expect(unknown).not.toContain("loud");
  });
});
