import { describe, expect, test } from "vitest";
import { assemble } from "./prerender.ts";

const rendered = { brandId: "network", head: "<title>t</title>", rootAttributes: "", html: "<p>hi</p>", script: true } as const;
const template = '<html lang="en"><head><!--app-head--></head><body><div id="root"><!--app-html--></div></body></html>';

describe("assemble prerender slots", () => {
  test("fills every slot of the built template", () => {
    const page = assemble(template, rendered);
    expect(page).toContain('<html lang="en" data-brand="network">');
    expect(page).toContain('<div id="root"><p>hi</p></div>');
  });

  test("a drifted template refuses instead of shipping an empty page", () => {
    expect(() => assemble(template.replace('lang="en"', 'lang="en-US"'), rendered)).toThrow("prerender slot");
    expect(() => assemble(template.replace('<div id="root">', '<div id="root" class="x">'), rendered)).toThrow("prerender slot");
    expect(() => assemble(template.replace("<!--app-head-->", ""), rendered)).toThrow("prerender slot");
  });
});
