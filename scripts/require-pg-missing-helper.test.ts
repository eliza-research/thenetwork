import { describe, expect, test } from "vitest";
import { missingPg } from "./require-pg.ts";

describe("require-pg guard", () => {
  test("a helper that cannot load is reported missing, not a crash", async () => {
    await expect(missingPg(["./no-such-pg-helper.ts"])).resolves.toEqual(["./no-such-pg-helper.ts"]);
  });
});
