import { describe, expect, test } from "vitest";
import { assemble } from "../prerender.ts";
import type { RenderedPage } from "../src/entry-server.tsx";

const template = '<html lang="en"><head><!--app-head--></head><body><div id="root"><!--app-html--></div><script type="module" src="/a.js"></script></body></html>';

const page = (over: Partial<RenderedPage>): RenderedPage => ({
  brandId: "ntwrk" as RenderedPage["brandId"],
  head: "<title>Hi</title>",
  rootAttributes: "",
  html: "<p>Hello</p>",
  script: true,
  ...over,
});

describe("site prerender assembly", () => {
  test("dollar sequences in the rendered page stay literal", () => {
    const out = assemble(template, page({
      head: "<title>Save $$ today</title>",
      html: "<p>It costs $$5, not $&amp; and not $' either</p>",
    }));
    expect(out).toContain("<title>Save $$ today</title>");
    expect(out).toContain("<p>It costs $$5, not $&amp; and not $' either</p>");
    expect(out).not.toContain("<!--app-head-->");
    expect(out).not.toContain("<!--app-html-->");
  });

  test("a plain page assembles as before, script kept or dropped", () => {
    expect(assemble(template, page({}))).toContain('<div id="root"><p>Hello</p></div>');
    expect(assemble(template, page({ script: false }))).not.toContain('<script type="module"');
  });
});
