import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { BlooioAdapter } from "../service/channel.ts";

// Two networks of one app share the sending line; each runtime's queue must
// stamp (and therefore drain) only its own network's rows.
describe("line queue network scope", () => {
  test("enqueue stamps the runtime's network_id", async () => {
    const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
    for (const city of ["nyc", "sf"]) {
      const rows: Record<string, unknown>[] = [];
      const tx = Object.assign(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!Array.isArray(strings)) return strings; // tx(row) fragment
          if (strings.join("?").includes("insert into platform.outbound")) {
            rows.push(values[0] as Record<string, unknown>);
            return Promise.resolve([{ id: (values[0] as { id: string }).id }]);
          }
          return Promise.resolve([]);
        },
        { array: (v: unknown) => v },
      );
      const adapter = new BlooioAdapter({
        app: "friendship", city, from: "+12125550100", clock, log: () => {},
        provider: { kind: "sim", send: async () => ({ providerMessageId: "sim:1", status: "sent" as const }) },
      });
      adapter.attach({
        id: `friendship:${city}`, app: { id: "friendship" }, city, net: {},
        memberOf: () => undefined, db: tx, instance: "test",
        outboundRecipientKey: () => "key",
      } as never);
      await adapter.queue.enqueue(tx as never, [
        { id: `m-${city}`, to: "+12125550102", kind: "transactional", text: "update", city },
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.network_id).toBe(`friendship:${city}`);
    }
  });
});
