import { describe, expect, test } from "vitest";
import { runEmulateCleanupSteps } from "./emulate-stack.ts";

describe("emulate stack cleanup failures", () => {
  test("every step runs in reverse order and the failures reject", async () => {
    const ran: string[] = [];
    const steps = [
      () => { ran.push("first-registered"); },
      async () => { ran.push("failing"); throw new Error("port still bound"); },
      () => { ran.push("last-registered"); },
    ];
    const err = await runEmulateCleanupSteps(steps).catch((e: unknown) => e);
    expect(ran).toEqual(["last-registered", "failing", "first-registered"]);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors).toEqual([expect.objectContaining({ message: "port still bound" })]);
    expect(steps).toEqual([]);
  });

  test("all-clean steps resolve", async () => {
    const ran: string[] = [];
    await expect(runEmulateCleanupSteps([() => { ran.push("a"); }])).resolves.toBeUndefined();
    expect(ran).toEqual(["a"]);
  });
});
