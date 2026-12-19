import { describe, expect, it } from "vitest";
import { RelayDesk } from "../src/relay.ts";

const members: Record<string, any> = {
  a: { id: "a", firstName: "Ari", age: 30, optedOut: false, held: false, markedMinor: false },
  b: { id: "b", firstName: "José", age: 30, optedOut: false, held: false, markedMinor: false },
};
const match: any = { id: "m1", participants: ["a", "b"], acceptedBy: ["a", "b"], status: "mutual", negativeFeedback: false, at: 1 };
const host: any = {
  app: "friendship", now: () => 1, member: (id: string) => members[id], matchesOf: () => [match],
  blocked: () => false, privateFacts: () => ({ forbidden: [], canaries: [] }), ratesPhotos: false,
  send: () => "sent", minorSignal: () => {}, severeBlock: () => {}, classifierFailed: () => {},
};

describe("relay target name folding", () => {
  it("matches an accented first name typed without the accent", () => {
    const desk = new RelayDesk(host);
    for (const name of ["José", "Jose", "jose", "JOSE", "José ", "  jose  "]) {
      expect(desk.matchFor("a" as any, undefined, name).choice).toBe("RelayToOnlyMatch");
    }
    expect(desk.matchFor("a" as any, undefined, "Maria").choice).toBe("RelayToNoMatch");
  });
});
