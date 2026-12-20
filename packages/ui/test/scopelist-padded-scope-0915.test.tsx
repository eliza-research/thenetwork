import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";

describe("ScopeList padded scope name", () => {
  test("a padded scope name still describes the scope", () => {
    const html = renderToStaticMarkup(<ScopeList scopes={[" apps:read ", "\tmembership:read"]} />);
    expect(html).toContain("See which Network apps are available");
    expect(html).toContain("Read your membership status");
  });
  test("an unknown scope still stops the render", () => {
    expect(() => renderToStaticMarkup(<ScopeList scopes={[" unknown:scope "]} />)).toThrow(/cannot describe/);
  });
});
