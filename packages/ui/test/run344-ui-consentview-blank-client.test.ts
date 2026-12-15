import { describe, expect, test } from "vitest";
import { ConsentView } from "../src/components/ConsentView.tsx";

describe("ui-consentview-blank-client", () => {
  test("ui-consentview-blank-client", () => {
    { expect(JSON.stringify(ConsentView({ app: "Ntwrk", rid: "r1", clientName: "   ", redirectHost: "example.com", scopes: [] }))).toContain("An unnamed assistant"); }
    { expect(JSON.stringify(ConsentView({ app: "Ntwrk", rid: "r1", clientName: " Helper ", redirectHost: "example.com", scopes: [] }))).toContain("Helper"); }
  });
});
