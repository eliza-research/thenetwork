import { describe, expect, it } from "vitest";
import { keywordApp } from "../src/apps.ts";

describe("keywordApp spaced domain names", () => {
  it("reads a whole message naming an app domain with a space for its dot", () => {
    expect(keywordApp("slop date")).toBe("slop");
    expect(keywordApp("join slop date")).toBe("slop");
    expect(keywordApp("friends help")).toBe("friends");
    expect(keywordApp("join friends help")).toBe("friends");
    expect(keywordApp("peon biz")).toBe("peon");
    expect(keywordApp("ntwrk party")).toBe("ntwrk");
    expect(keywordApp("www slop date")).toBe("slop");
  });

  it("keeps dotted names and rejects a domain inside a sentence", () => {
    expect(keywordApp("slop")).toBe("slop");
    expect(keywordApp("join slop.date")).toBe("slop");
    expect(keywordApp("www.friends.help")).toBe("friends");
    expect(keywordApp("the network")).toBe("ntwrk");
    expect(keywordApp("join slop date please")).toBeUndefined();
    expect(keywordApp("slop dates")).toBeUndefined();
  });
});
