import { describe, expect, test } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("memberQuestion status suffix", () => {
  test("are there any matches on the network reads as a status question", () => {
    expect(memberQuestion("are there any matches?")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("any matches on the network?")).toEqual({ kind: "status", namedNetwork: true });
    expect(memberQuestion("are there any matches on the network?")).toEqual({ kind: "status", namedNetwork: true });
    expect(memberQuestion("are there matches in ntwrk.party?")).toEqual({ kind: "status", namedNetwork: true });
    expect(memberQuestion("are there any new matches?")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("are there new matches?")).toEqual({ kind: "status", namedNetwork: false });
    expect(memberQuestion("are there any new matches on the network?")).toEqual({ kind: "status", namedNetwork: true });
    expect(memberQuestion("are there new matches on the network?")).toEqual({ kind: "status", namedNetwork: true });
  });
});
