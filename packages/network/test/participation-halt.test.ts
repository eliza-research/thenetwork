import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand halt", () => {
  test("halt pauses matching like pause", () => {
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("halt my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("halt my introductions")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("halting something else or a dated halt is not the bare pause", () => {
    expect(participationCommand("halt my phone")).toBeUndefined();
    expect(participationCommand("halt my matches tomorrow")).toBeUndefined();
  });
});
