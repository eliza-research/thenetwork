import { describe, expect, test } from "vitest";
import { cloneTestDb } from "../dev-pg.ts";

describe("db-clone-opts-type", () => {
  test("db-clone-opts-type", () => {
    await expect(cloneTestDb("probe_db", { skipUp: "false" } as never)).rejects.toThrow(/skipUp must be a boolean/);
  });
});
