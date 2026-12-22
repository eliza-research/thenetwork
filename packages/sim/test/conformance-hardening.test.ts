import { describe, expect, it } from "vitest";
import { networkPack } from "../../engine/src/packs/network/index.ts";
import { conformance } from "../blocks/conformance.ts";
import { Block } from "../blocks/gate.ts";

describe("conformance block hardening", () => {
  it("passes all hardened conformance checks on networkPack (including objective leak check, non-vacuous probes, and alternates)", async () => {
    const b = new Block("conformance-test", false);
    await conformance(b, networkPack, { seeds: [1] });
    const failed = b.gates.filter(g => !g.pass);
    expect(failed).toEqual([]);
    expect(b.gates.length).toBeGreaterThanOrEqual(6);
  }, 20_000);
});
