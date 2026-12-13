import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";
describe("pg notify store parity", () => {
  test("repeated ids return once and a NaN cap bound uses the epoch", async () => {
    const seen: unknown[] = [];
    const row = { id: 7, dedupe_key: "k", person_id: "p1", app_id: "friends", event_type: "plan", subject_id: "s1", urgency: "normal", summary: "Dinner", created_at: new Date(1000) };
    const sql = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        seen.push(...values);
        return strings.join("?").includes("notify.deliveries") ? [{ sent_at: new Date(2000) }] : [row];
      },
      { array: (v: unknown) => v },
    );
    const store = new PgNotifyStore(sql as never);
    expect(await store.getItems(["inb_7", "inb_7"])).toHaveLength(1);
    expect(await store.capSendsSince("p1", Number.NaN)).toEqual([2000]);
    const bound = seen.find((v) => v instanceof Date) as Date;
    expect(bound.getTime()).toBe(0);
  });
});
