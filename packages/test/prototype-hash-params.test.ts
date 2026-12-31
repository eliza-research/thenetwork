import { readFileSync } from "node:fs";
import { join } from "node:path";

const loadProto = (hash = ""): any => {
  const code = readFileSync(join(import.meta.dirname, "../../prototype/shared.js"), "utf8");
  const window: any = { location: { hash } };
  new Function("window", code)(window);
  return window.NetworkProto;
};

import { describe, expect, it } from "vitest";

describe("prototype parseHashParams", () => {
  it("keeps a malformed percent escape as text instead of throwing", () => {
    const proto = loadProto("#brand=%E0%A4%A&view=join&");
    expect(proto.parseHashParams()).toEqual({ brand: "%E0%A4%A", view: "join" });
  });

  it("keeps a malformed bare view and still decodes valid escapes", () => {
    expect(loadProto("#%E0%A4%A").parseHashParams()).toEqual({ view: "%E0%A4%A" });
    expect(loadProto("#brand=love%20x").parseHashParams()).toEqual({ brand: "love x" });
  });
});
