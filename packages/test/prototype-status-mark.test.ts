import { readFileSync } from "node:fs";
import { join } from "node:path";

const loadProto = (hash = ""): any => {
  const code = readFileSync(join(import.meta.dirname, "../../prototype/shared.js"), "utf8");
  const window: any = { location: { hash } };
  new Function("window", code)(window);
  return window.NetworkProto;
};

import { describe, expect, it } from "vitest";

describe("prototype statusMarkHtml", () => {
  it("does not put an unknown tone into the class attribute", () => {
    const proto = loadProto();
    const html = proto.statusMarkHtml('x" onclick="evil', "Hi");
    expect(html).toContain("tone-neutral");
    expect(html).not.toContain("onclick");
  });

  it("keeps the tones the prototype pages use", () => {
    const proto = loadProto();
    for (const tone of ["ok", "warn", "destructive", "primary", "info", "neutral"]) {
      expect(proto.statusMarkHtml(tone, "Hi"), tone).toContain(`tone-${tone}`);
    }
  });
});
