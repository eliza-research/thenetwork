import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-constructor-blank-url", () => {
  test("notify-pg-constructor-blank-url", () => {
    expect(() => new PgNotifyStore("  ")).toThrow(/database url/); expect(() => new PgNotifyStore("")).toThrow(/database url/);
    const store = new PgNotifyStore({} as never); expect(store).toBeInstanceOf(PgNotifyStore);
  });
});
