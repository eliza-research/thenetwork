import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-constructor-null-db", () => {
  test("notify-pg-constructor-null-db", async () => {
    expect(() => new PgNotifyStore(null as never)).toThrow(/database url or sql client/); expect(() => new PgNotifyStore(undefined as never)).toThrow(/database url or sql client/);
    const store = new PgNotifyStore({ close: async () => {} } as never); await store.close();
  });
});
