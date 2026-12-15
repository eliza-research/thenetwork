import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-sure", () => {
  test("net-extract-consent-sure", () => {
    expect(validateUnderstood({ consent: "sure" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "nope" }).consent).toBe("no");
  });
});
