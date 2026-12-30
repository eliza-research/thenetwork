import { describe, expect, it } from "vitest";
import {
  isTagAllowedInContext,
  listTagsByFacet,
  privacyScopeForTag,
  type TagNode,
} from "../src/tags/ontology.ts";

describe("tags/ontology hardening", () => {
  it("returns defensive copies from listTagsByFacet so callers cannot mutate the ontology registry", () => {
    const first = listTagsByFacet("interest");
    const originalLen = first.length;
    expect(originalLen).toBeGreaterThan(0);
    (first as TagNode[]).pop();
    const second = listTagsByFacet("interest");
    expect(second.length).toBe(originalLen);
  });

  it("fails closed on prototype-named lanes and unknown filterMode/provenance in isTagAllowedInContext", () => {
    expect(
      isTagAllowedInContext("interest:climbing", "constructor" as never, "soft", "explicit_user", false),
    ).toBe(false);
    expect(
      isTagAllowedInContext("interest:climbing", "Friend", "unknown" as never, "explicit_user", false),
    ).toBe(false);
    expect(
      isTagAllowedInContext("interest:climbing", "Friend", "soft", "unknown" as never, false),
    ).toBe(false);
    expect(
      isTagAllowedInContext("interest:climbing", "Friend", "soft", "explicit_user", false),
    ).toBe(true);
  });

  it("rejects invalid requested privacyScope values and enforces agent_private for sensitive/unknown tags", () => {
    expect(privacyScopeForTag("interest:climbing", "public_leak" as never)).toBe("matchable");
    expect(privacyScopeForTag("interest:climbing", "shareable")).toBe("shareable");
    expect(privacyScopeForTag("ethnicity:east_asian", "shareable")).toBe("agent_private");
    expect(privacyScopeForTag("unknown:tag", "shareable")).toBe("agent_private");
  });
});
