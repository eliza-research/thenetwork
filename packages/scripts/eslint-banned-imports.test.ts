import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// no-restricted-imports applies to static imports only, so the banned-package list in
// eslint.config.js needs the dynamic-load selectors beside it or import("zustand") and
// require("vue") lint clean in the UI. A later no-restricted-syntax block replaces an
// earlier one for the same files, so the selectors must be spread into both blocks that
// cover UI files (the UI block and the site block that follows it).
test("the banned-package pattern also covers dynamic import() and require()", () => {
  const config = readFileSync(join(import.meta.dirname, "../../eslint.config.js"), "utf8");
  expect(config).toContain("ImportExpression[source.value=/");
  expect(config).toContain('CallExpression[callee.name="require"][arguments.0.value=/');
  expect(config.match(/\.\.\.bannedLoads/g)).toHaveLength(2);
});
