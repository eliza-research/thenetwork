import { describe, expect, test } from "vitest";
import { DryRunAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-dryrun-mask-nonphone", () => {
  test("blooio-dryrun-mask-nonphone", async () => {
    const logs: string[] = []; const dry = new DryRunAdapter({ kind: "blooio", send: async () => ({ providerMessageId: "x", status: "queued" }) } as never, (line: string) => logs.push(line)); await dry.send({ to: "person1234@example.com", text: "hi", idempotencyKey: "dry-1" } as never); expect(logs[0]).not.toContain("1234"); expect(logs[0]).toContain("***");
    const logs2: string[] = []; const dry2 = new DryRunAdapter({ kind: "blooio", send: async () => ({ providerMessageId: "x", status: "queued" }) } as never, (line: string) => logs2.push(line)); await dry2.send({ to: "+12125558912", text: "hi", idempotencyKey: "dry-2" } as never); expect(logs2[0]).toContain("***8912");
  });
});
