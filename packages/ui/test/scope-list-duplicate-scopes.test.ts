import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";

interface ListItem {
  key: string;
  props: { children: string };
}

function items(scopes: string[]): ListItem[] {
  const element = ScopeList({ scopes }) as { props: { children: ListItem[] } };
  return element.props.children;
}

describe("ScopeList shows each requested scope once", () => {
  test("a repeated scope renders one sentence in first-seen order", () => {
    const rendered = items(["apps:read", "profile:read", "apps:read", "apps:read", "profile:read"]);
    expect(rendered).toHaveLength(2);
    expect(rendered.map((item) => item.key)).toEqual(["apps:read", "profile:read"]);
    expect(new Set(rendered.map((item) => item.props.children)).size).toBe(2);
  });

  test("distinct scopes render unchanged and an unknown scope still stops the render", () => {
    const rendered = items(["profile:read", "apps:read", "photos:use"]);
    expect(rendered.map((item) => item.key)).toEqual(["profile:read", "apps:read", "photos:use"]);
    expect(() => items(["apps:read", "unknown:scope"])).toThrow();
    expect(items([])).toEqual([]);
  });
});
