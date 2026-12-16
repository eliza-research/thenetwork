import { describe, expect, test } from "vitest";
import { privacyScopeForTag, TAG_ONTOLOGY } from "../src/tags/ontology.ts";

describe("core-tag-privacy-requested-invalid", () => {
  test("core-tag-privacy-requested-invalid", () => {
    const plain = TAG_ONTOLOGY.find(n => !n.sensitive)!; expect(privacyScopeForTag(plain.id, "public" as never)).toBe("agent_private"); expect(privacyScopeForTag(plain.id, "" as never)).toBe("agent_private"); expect(privacyScopeForTag(plain.id, " agent_private " as never)).toBe("agent_private"); expect(privacyScopeForTag(plain.id, "AGENT_PRIVATE" as never)).toBe("agent_private"); expect(privacyScopeForTag(plain.id, " Shareable " as never)).toBe("shareable"); expect(privacyScopeForTag(plain.id, "unknown_scope" as never)).toBe("agent_private");
    expect(privacyScopeForTag(plain.id, "shareable")).toBe("shareable"); expect(privacyScopeForTag("nope:nope", "shareable")).toBe("agent_private");
  });
});
