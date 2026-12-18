import { describe, expect, it } from "vitest";
import { assemble } from "./prerender.ts";

describe("assemble", () => {
  it("dollar signs in the rendered head and body are inserted verbatim", () => {
    const out = assemble('<html lang="en"><!--app-head--><div id="root"><!--app-html--></div>',
      { brandId: "x", head: "price $$ and $& end", rootAttributes: "", html: "a $' b", script: true } as never);
    expect(out).toContain("price $$ and $& end");
    expect(out).toContain("a $' b");
  });
});
