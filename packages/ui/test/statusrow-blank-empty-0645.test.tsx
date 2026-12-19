import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { StatusRow } from "../src/components/console/StatusRow.tsx";

describe("StatusRow blank lines", () => {
  test("a blank empty line falls back to the default", () => {
    expect(renderToStaticMarkup(<StatusRow view="PanelEmpty" empty="   " />)).toContain("Nothing to show.");
  });
  test("a blank unavailable line falls back to the default", () => {
    expect(renderToStaticMarkup(<StatusRow view="PanelUnavailable" unavailable="" />)).toContain("Not available here.");
  });
  test("real lines still show", () => {
    expect(renderToStaticMarkup(<StatusRow view="PanelEmpty" empty="No cases yet." />)).toContain("No cases yet.");
    expect(renderToStaticMarkup(<StatusRow view="PanelUnavailable" unavailable="Not on this server." />)).toContain("Not on this server.");
  });
});
