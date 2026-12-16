import { describe, expect, test } from "vitest";
import { connectedHrefOf } from "../src/components/ConnectedAssistantsView.tsx";

describe("ui-connected-padded-page-revoke-href", () => {
  test("ui-connected-padded-page-revoke-href", () => {
    expect(connectedHrefOf("  /oauth/consents  ", "/oauth/consents")).toBe("/oauth/consents"); expect(connectedHrefOf("  /oauth/revoke  ", "/oauth/consents")).toBe("/oauth/revoke");
    expect(connectedHrefOf("   ", "/oauth/consents")).toBe("/oauth/consents"); expect(connectedHrefOf("/oauth/consents", "/x")).toBe("/oauth/consents");
    expect(connectedHrefOf("   ", "/oauth/consents/revoke")).toBe("/oauth/consents/revoke");
  });
});
