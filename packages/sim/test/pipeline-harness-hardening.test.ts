import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/index.ts";
import { DEV_PG_PORT } from "../../db/dev-pg.ts";
import { dropDb, FakeBlooio, parseThrowawayDbName, receipts, run, START } from "../blocks/pipeline/harness.ts";

describe("pipeline harness hardening", () => {
  it("refuses to drop non-throwaway, remote, wrong-port, or SQL-injected database URLs", async () => {
    expect(parseThrowawayDbName(`postgres://postgres@localhost:${DEV_PG_PORT}/pipeline_sim_1234_1`)).toBe("pipeline_sim_1234_1");
    await expect(dropDb(`postgres://postgres@localhost:${DEV_PG_PORT}/network`)).rejects.toThrow(/non-throwaway/);
    await expect(dropDb(`postgres://postgres@localhost:${DEV_PG_PORT}/pipeline_sim_1;drop`)).rejects.toThrow(/non-throwaway/);
    await expect(dropDb(`postgres://postgres@example.com:${DEV_PG_PORT}/pipeline_sim_1234`)).rejects.toThrow(/non-local/);
    await expect(dropDb("postgres://postgres@localhost:5432/pipeline_sim_1234")).rejects.toThrow(/unexpected port/);
  });

  it("rejects non-positive or non-finite simulation step and negative duration", async () => {
    const clock = new SimClock(START);
    const fake = new FakeBlooio(clock);
    await expect(run({} as never, clock, fake, 60_000, 0)).rejects.toThrow(/step/);
    await expect(run({} as never, clock, fake, 60_000, -100)).rejects.toThrow(/step/);
    await expect(run({} as never, clock, fake, -1, 1000)).rejects.toThrow(/duration/);
  });

  it("retains unreceipted provider ids and throws when the receipt webhook returns non-2xx", async () => {
    const clock = new SimClock(START);
    const fake = new FakeBlooio(clock);
    await fake.send({ to: "+12125550199", text: "hi", idempotencyKey: "k1" } as never);
    const failingSvc = {
      fetch: async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
    };
    await expect(receipts(failingSvc as never, clock, fake)).rejects.toThrow(/HTTP 500/);
    expect(fake.unreceipted).toHaveLength(1);
  });
});
