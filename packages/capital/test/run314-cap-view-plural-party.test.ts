import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-plural-party", () => {
  test("cap-view-plural-party", () => {
    const e = (id: string, label: string) => ({ id, member: "m1", t: 0, category: "organizing", sign: 1, amount: 1, base: 1, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([e("e1", "dinner party"), e("e2", "dinner party")])).toContain("2 dinner parties");
    expect(whatYouBuilt([e("e1", "class"), e("e2", "class")])).toContain("2 classes");
    expect(whatYouBuilt([e("e1", "dinner")])).toContain("a dinner");
  });
});
