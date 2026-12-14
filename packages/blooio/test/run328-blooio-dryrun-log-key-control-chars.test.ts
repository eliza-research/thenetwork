import { describe, expect, test } from "vitest";
import { DryRunAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-dryrun-log-key-control-chars", () => {
  test("blooio-dryrun-log-key-control-chars", async () => {
    const logs: string[] = []; const dry = new DryRunAdapter({ kind: "sim" } as never, (line) => logs.push(line)); await dry.send({ to: "+12125550101", text: "hi", idempotencyKey: "k\n[dry-run] would send to ***9999" }); expect(logs).toHaveLength(1); expect(logs[0]).not.toContain("\n");
    const logs2: string[] = []; const dry2 = new DryRunAdapter({ kind: "sim" } as never, (line) => logs2.push(line)); await dry2.send({ to: "+12125550101", text: "hi", idempotencyKey: "tn:row-1" }); expect(logs2[0]).toContain("(key tn:row-1)");
  });
});
