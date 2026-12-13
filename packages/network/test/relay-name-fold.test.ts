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

describe("relay target name folding", () => {
  test("hyphen and apostrophe variants select the match", () => {
    expect(desk("Mary-Jane").matchFor("me" as never, undefined, "Mary Jane").match?.id).toBe("m1");
    expect(desk("O'Brien").matchFor("me" as never, undefined, "OBrien").match?.id).toBe("m1");
    expect(desk("Mary-Jane").matchFor("me" as never, undefined, "Mary-Jane").match?.id).toBe("m1");
    expect(desk("Mary-Jane").matchFor("me" as never, undefined, "Someone Else").match).toBeUndefined();
  });
});
