import { describe, expect, test } from "vitest";
import { networkProbeText } from "../src/packs/network/copy.ts";

describe("eng-network-probe-blank-parts", () => {
  test("eng-network-probe-blank-parts", () => {
    const t = networkProbeText({ lane: "social", kind: "intro", when: "  ", othersCount: 1, contributor: false, mutual: " " }, " ", " ", " ");
    expect(t).not.toContain("friend of  "); expect(t).not.toContain("around ,"); expect(t).toContain("someone");
    const ok = networkProbeText({ lane: "social", kind: "intro", when: "Saturday", othersCount: 1, contributor: false, mutual: "Ana" }, "chess");
    expect(ok).toContain("a friend of Ana around chess, Saturday");
    const punct = networkProbeText({ lane: "social", kind: "intro", when: "Saturday", othersCount: 1, contributor: false, mutual: "Ana" }, "chess", ".");
    expect(punct).not.toContain("They're into");
    const noMutual = networkProbeText({ lane: "social", kind: "intro", when: "Saturday", othersCount: 1, contributor: false, mutual: "." }, "chess");
    expect(noMutual).toContain("meeting someone around chess");
    const noParts = networkProbeText({ lane: "social", kind: "intro", when: ".", othersCount: 1, contributor: false, mutual: "Ana" }, ".", undefined, ".");
    expect(noParts).toContain("around meeting up, soon");
  });
});
