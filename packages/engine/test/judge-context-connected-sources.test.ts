import { describe, expect, it } from "vitest";
import { summarizeConnectedSources } from "../src/packs/network/judgeContext.ts";

describe("summarizeConnectedSources allowlist enforcement", () => {
  const NOW = Date.UTC(2026, 11, 12, 12);

  it("drops non-allowlisted top-level identifying fields such as handle, name, and username", () => {
    const summary = summarizeConnectedSources(
      {
        provider: "github",
        connected: true,
        handle: "jay_private",
        name: "Jay Lee",
        username: "jaylee99",
        phone: "555-0199",
      },
      NOW,
    );
    expect(summary).toEqual({
      provider: "github",
      connected: true,
    });
  });

  it("preserves provider-keyed nested objects while sanitizing their fields through the SAFE allowlist", () => {
    const summary = summarizeConnectedSources(
      {
        github: {
          provider: "github",
          connected: true,
          facetCount: 4,
          handle: "jay_private",
          name: "Jay Lee",
        },
      },
      NOW,
    );
    expect(summary).toEqual({
      github: {
        provider: "github",
        connected: true,
        facetCount: 4,
      },
    });
  });
});
