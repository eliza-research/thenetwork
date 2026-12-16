import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Spinner.tsx", import.meta.url), "utf8");

describe("ui-spinner-size-case", () => {
  test("ui-spinner-size-case", () => {
    expect(source).toContain("shownSize");
    expect(source).toContain("Spinner");
  });
});
