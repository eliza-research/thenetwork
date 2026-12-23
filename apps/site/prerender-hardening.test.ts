import { describe, expect, test } from "vitest";
import { assemble } from "./prerender.ts";
import type { AppKey } from "../../packages/core/src/generated/brandIdentity.ts";

const BASE_TEMPLATE = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  "<!--app-head-->",
  '  <script crossorigin type="module" src="/assets/app.js"></script>',
  '  <link crossorigin rel="modulepreload" href="/assets/vendor.js">',
  '  <script type="application/ld+json">{"@type":"WebSite"}</script>',
  "</head>",
  '<body><div id="root"><!--app-html--></div></body>',
  "</html>",
].join("\n");

describe("prerender assemble hardening", () => {
  test("strips module scripts and modulepreload links even when attributes precede type/rel, while preserving non-module scripts", () => {
    const out = assemble(BASE_TEMPLATE, {
      brandId: "love" as AppKey,
      head: "<title>Test</title>",
      rootAttributes: ' data-page="privacy"',
      html: "<main>Privacy</main>",
      script: false,
    });
    expect(out).not.toContain("/assets/app.js");
    expect(out).not.toContain("/assets/vendor.js");
    expect(out).toContain('type="application/ld+json"');
    expect(out).toContain('<main>Privacy</main>');
  });

  test("preserves module scripts and modulepreload links when script is enabled", () => {
    const out = assemble(BASE_TEMPLATE, {
      brandId: "love" as AppKey,
      head: "<title>Test</title>",
      rootAttributes: "",
      html: "<main>Home</main>",
      script: true,
    });
    expect(out).toContain("/assets/app.js");
    expect(out).toContain("/assets/vendor.js");
  });

  test("does not strip non-module scripts or links that only have data-type/data-rel attributes", () => {
    const templateWithDataAttrs = [
      "<!doctype html>",
      '<html lang="en">',
      "<head>",
      "<!--app-head-->",
      '  <script data-type="module" type="application/ld+json">{"@type":"WebSite"}</script>',
      '  <link data-rel="modulepreload" rel="stylesheet" href="/assets/style.css">',
      '  <script type=module src="/assets/unquoted.js"></script>',
      '  <link rel=modulepreload href="/assets/unquoted-vendor.js">',
      "</head>",
      '<body><div id="root"><!--app-html--></div></body>',
      "</html>",
    ].join("\n");
    const out = assemble(templateWithDataAttrs, {
      brandId: "love" as AppKey,
      head: "<title>Test</title>",
      rootAttributes: "",
      html: "<main>Safe</main>",
      script: false,
    });
    expect(out).toContain('data-type="module"');
    expect(out).toContain('data-rel="modulepreload"');
    expect(out).toContain("/assets/style.css");
    expect(out).not.toContain("/assets/unquoted.js");
    expect(out).not.toContain("/assets/unquoted-vendor.js");
  });

  test("escapes HTML attribute metacharacters in data-brand", () => {
    const out = assemble(BASE_TEMPLATE, {
      brandId: 'love" onload="alert(1)' as unknown as AppKey,
      head: "",
      rootAttributes: "",
      html: "<main>Safe</main>",
      script: false,
    });
    expect(out).toContain('data-brand="love&quot; onload=&quot;alert(1)"');
    expect(out).not.toContain('onload="alert(1)"');
  });
});
