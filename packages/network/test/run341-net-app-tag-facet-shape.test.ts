import { describe, expect, test } from "vitest";
import { appTagFacet } from "../src/apphooks.ts";

describe("net-app-tag-facet-shape", () => {
  test("net-app-tag-facet-shape", () => {
    const bad = appTagFacet("ada", { tag: "climbing", kind: "secret" as never, scope: "public" as never, at: NaN });
    expect(bad.kind).toBe("fact"); expect(bad.scope).toBe("agent_private"); expect(bad.validFrom).toBe(0);
    const good = appTagFacet("ada", { tag: "climbing", kind: "interest", scope: "shareable", at: 123 });
    expect(good.kind).toBe("interest"); expect(good.scope).toBe("shareable"); expect(good.validFrom).toBe(123);
  });
});
