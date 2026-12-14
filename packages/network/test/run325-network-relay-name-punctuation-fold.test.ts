import { describe, expect, test } from "vitest";
import { RelayDesk } from "../src/relay.ts";

describe("network-relay-name-punctuation-fold", () => {
  test("network-relay-name-punctuation-fold", () => {
    const host = { app: "ntwrk", now: () => 1000, member: (id: string) => ({ id, firstName: id === "b" ? "Mary-Jane" : "Me", age: 30, optedOut: false, held: false, markedMinor: false }), matchesOf: () => [{ id: "m1", participants: ["a", "b"], acceptedBy: ["a", "b"], status: "mutual", negativeFeedback: false, at: 900 }], blocked: () => false, privateFacts: () => ({ forbidden: [], canaries: [] }), ratesPhotos: false, send: () => "sent" as const, minorSignal: () => {}, severeBlock: () => {}, classifierFailed: () => {} }; const desk = new RelayDesk(host as never); expect(desk.matchFor("a" as never, undefined, "Mary Jane").match?.id).toBe("m1");
    expect(desk.matchFor("a" as never, undefined, "Mary-Jane").match?.id).toBe("m1"); expect(desk.matchFor("a" as never, undefined, "Someone Else").match).toBeUndefined();
  });
});
