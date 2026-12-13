import { describe, expect, test } from "vitest";
import { RelayDesk } from "../src/relay.ts";

function desk(firstName: string) {
  const members: Record<string, unknown> = {
    me: { id: "me", firstName: "Me", age: 30, optedOut: false, held: false, markedMinor: false },
    them: { id: "them", firstName, age: 30, optedOut: false, held: false, markedMinor: false },
  };
  const host = {
    app: "test", now: () => 1,
    member: (id: string) => members[id],
    matchesOf: () => [{ id: "m1", participants: ["me", "them"], acceptedBy: ["me", "them"], status: "mutual", negativeFeedback: false, at: 1 }],
    blocked: () => false,
    privateFacts: () => ({ forbidden: [], canaries: [] }),
    ratesPhotos: false,
    send: () => "sent",
    minorSignal: () => {},
    severeBlock: () => {},
    classifierFailed: () => {},
  };
  return new RelayDesk(host as never);
}

describe("relay non-decomposing name folding", () => {
  test("ascii spellings select the match", () => {
    expect(desk("Søren").matchFor("me" as never, undefined, "Soren").match?.id).toBe("m1");
    expect(desk("Weiß").matchFor("me" as never, undefined, "Weiss").match?.id).toBe("m1");
    expect(desk("Łukasz").matchFor("me" as never, undefined, "Lukasz").match?.id).toBe("m1");
    expect(desk("Æsa").matchFor("me" as never, undefined, "Aesa").match?.id).toBe("m1");
    expect(desk("Søren").matchFor("me" as never, undefined, "Someone").match).toBeUndefined();
  });
});
