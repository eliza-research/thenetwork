import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ConnectedAssistantsView } from "../src/components/ConnectedAssistantsView.tsx";

describe("ConnectedAssistantsView", () => {
  test("a grant listed twice shows one card, and a distinct grant still shows", () => {
    const grant = { id: "grant_a", clientName: "Alpha Assistant", allowedOn: "2026-12-01", scopes: [] };
    const html = renderToStaticMarkup(
      <ConnectedAssistantsView app="Ntwrk" view="ListView" grants={[grant, grant, { ...grant, id: "grant_b", clientName: "Beta Assistant" }]} />,
    );
    expect(html.split("Alpha Assistant").length - 1).toBe(1);
    expect(html).toContain("Beta Assistant");
  });
});
