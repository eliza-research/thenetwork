import { describe, expect, it } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("resume my texts", () => {
  it("unpauses, like resume my matches", () => {
    expect(participationCommand("resume my texts")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("resume texts")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause my messages")).toEqual({ kind: "mode", pause: false });
  });
  it("keeps existing and unrelated readings", () => {
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("pause my texts until monday")).toEqual({ kind: "mode", pause: true, untilWeekday: 0 });
    expect(participationCommand("resume my homework")).toBeUndefined();
  });
});
