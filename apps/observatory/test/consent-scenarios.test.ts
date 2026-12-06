import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { game, T } from "./consent-fixture.ts";

describe("consent-first game mode (NYC)", () => {
  test.each(["spam_wave", "block_abuse", "minor_signal"])("scenario levels play in the observatory and their checks pass (%s)", async id => {
    const g = await game({ scenario: id });
    await g.control({ type: "step", ms: 5 * DAY });
    const r = await g.control({ type: "check_scenario" });
    expect(r.ok).toBe(true);
    const d = r.data as { pass: boolean; checks: { name: string; pass: boolean; detail: string }[] };
    expect([id, d.checks.filter(c => !c.pass).map(c => `${c.name}: ${c.detail}`)]).toEqual([id, []]);
    expect(g.state().network?.scenario?.id).toBe(id);
  }, T);
});
