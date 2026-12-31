import { readFileSync } from "node:fs";
import { join } from "node:path";

const loadProto = (hash = ""): any => {
  const code = readFileSync(join(import.meta.dirname, "../../prototype/shared.js"), "utf8");
  const window: any = { location: { hash } };
  new Function("window", code)(window);
  return window.NetworkProto;
};

import { describe, expect, it } from "vitest";

describe("prototype setBrand", () => {
  it("falls back to network for inherited object keys", () => {
    const attrs: Record<string, string> = {};
    (globalThis as any).document = {
      documentElement: { setAttribute: (key: string, value: string) => { attrs[key] = value; } },
    };
    const proto = loadProto();
    for (const id of ["constructor", "toString", "__proto__", "nope"]) {
      expect(proto.setBrand(id).id, id).toBe("network");
      expect(attrs["data-brand"], id).toBe("network");
    }
    expect(proto.setBrand("love").id).toBe("love");
    expect(attrs["data-brand"]).toBe("love");
  });
});
