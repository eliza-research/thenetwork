import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";

describe("ui-scopelist-duplicate-scopes", () => {
  test("ui-scopelist-duplicate-scopes", () => {
    { const out = ScopeList({ scopes: ["apps:read", "apps:read", "profile:read"] }); expect(out.props.children).toHaveLength(2); }
    { const out = ScopeList({ scopes: ["apps:read", "profile:read"] }); expect(out.props.children).toHaveLength(2); }
  });
});
