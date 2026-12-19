import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { StatusRow } from "../src/components/console/StatusRow.tsx";

it("falls back when the failure error is only whitespace", () => {
  const html = renderToStaticMarkup(<StatusRow view="PanelFailed" error="   " />);
  expect(html).toContain('role="alert"');
  expect(html).toContain("The read failed.");
});
it("keeps a real failure error", () => {
  const html = renderToStaticMarkup(<StatusRow view="PanelFailed" error="The server did not answer." />);
  expect(html).toContain("The server did not answer.");
  expect(html).not.toContain("The read failed.");
});
