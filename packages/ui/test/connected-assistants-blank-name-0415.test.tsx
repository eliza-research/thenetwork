import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ConnectedAssistantsView } from "../src/components/ConnectedAssistantsView.tsx";

describe("ConnectedAssistantsView", () => {
  test("a blank assistant name reads as unnamed and a blank app label adds nothing", () => {
    const html = renderToStaticMarkup(
      <ConnectedAssistantsView app="Friendship" view="ListView" grants={[{ id: "g1", clientName: "   ", appLabel: "  ", allowedOn: "2026-11-14", scopes: ["apps:read"] }]} />,
    );
    expect(html).toContain("An unnamed assistant");
    expect(html).not.toContain("as it calls itself");
    expect(html).not.toContain("(  )");
  });
  test("a real name still shows as itself", () => {
    const html = renderToStaticMarkup(
      <ConnectedAssistantsView app="Friendship" view="ListView" grants={[{ id: "g1", clientName: "Claude", allowedOn: "2026-11-14", scopes: ["apps:read"] }]} />,
    );
    expect(html).toContain("Claude");
    expect(html).toContain("as it calls itself");
  });
});
