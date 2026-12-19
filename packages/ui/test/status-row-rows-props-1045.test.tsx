import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { StatusRow } from "../src/components/console/StatusRow.tsx";

describe("StatusRow PanelRows", () => {
  test("className and wrapper props reach the rows container", () => {
    const html = renderToStaticMarkup(
      <StatusRow view="PanelRows" className="flex flex-col gap-2" data-testid="rows">
        <span>row</span>
      </StatusRow>,
    );
    expect(html).toContain('class="flex flex-col gap-2"');
    expect(html).toContain('data-testid="rows"');
    expect(html).toContain("<span>row</span>");
  });

  test("the other views still show their one line", () => {
    expect(renderToStaticMarkup(<StatusRow view="PanelEmpty" />)).toContain("Nothing to show.");
    expect(renderToStaticMarkup(<StatusRow view="PanelForbidden" />)).toContain("Your role cannot see this.");
  });
});
