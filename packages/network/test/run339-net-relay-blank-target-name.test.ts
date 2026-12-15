import { describe, expect, test } from "vitest";
import { RelayDesk } from "../src/relay.ts";

describe("net-relay-blank-target-name", () => {
  test("net-relay-blank-target-name", () => {
    const host = { app: "ntwrk", now: () => 1000, matchesOf: () => [{ id: "m1", participants: ["a", "b"], status: "mutual", acceptedBy: ["a", "b"], negativeFeedback: false, at: 1 }], member: () => ({ firstName: "" }), blocked: () => false, privateFacts: () => ({ forbidden: [], canaries: [] }), send: () => "sent", classifierFailed: () => {}, minorSignal: () => {}, severeBlock: () => {} } as never;
    const desk = new RelayDesk(host);
    expect(desk.matchFor("a" as never, undefined, "   ").choice).toBe("RelayToNoMatch");
    expect(desk.matchFor("a" as never).choice).toBe("RelayToOnlyMatch");
  });
});
