import { describe, expect, test } from "vitest";
import { extractDubSlug } from "../src/world/engine.ts";

describe("extractDubSlug lookalike hosts", () => {
  test("a host that only ends with a short-link host yields no slug", () => {
    expect(extractDubSlug("Check https://xdub.sh/abc123")).toBeUndefined();
    expect(extractDubSlug("Check https://notgo.ntwrk.party/abc123")).toBeUndefined();
    expect(extractDubSlug("Check https://evil-dub.sh/abc123")).toBeUndefined();
  });

  test("the real short-link hosts and the /go/ path keep their slug", () => {
    expect(extractDubSlug("Check https://dub.sh/nyc-spring_01!")).toBe("nyc-spring_01");
    expect(extractDubSlug("Check https://go.ntwrk.party/nyc-li-02!")).toBe("nyc-li-02");
    expect(extractDubSlug("Check https://DUB.SH/AbC123")).toBe("AbC123");
    expect(extractDubSlug("see /go/abc123 here")).toBe("abc123");
  });
});
