import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-nested-unknown-keys", () => {
  test("net-extract-nested-unknown-keys", () => {
    expect(() => validateUnderstood({ work: { mode: "jobs", salary: 10 } })).toThrow("unknown_work_key:salary");
    expect(() => validateUnderstood({ exchange: { side: "offering", address: "1 Main St" } })).toThrow("unknown_exchange_key:address");
    expect(validateUnderstood({ work: { mode: "jobs", side: "seeking" } }).work).toEqual({ mode: "jobs", side: "seeking" });
  });
});
