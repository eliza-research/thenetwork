import { describe, expect, test } from "vitest";
import { CORP_APP_IDS } from "../src/repository.ts";

describe("corp-app-ids-frozen", () => {
  test("corp-app-ids-frozen", () => {
    expect(Object.isFrozen(CORP_APP_IDS)).toBe(true);
    expect(CORP_APP_IDS).toContain("shared");
  });
});
