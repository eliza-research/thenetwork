import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand suspend", () => {
  test("suspend pauses matching like pause", () => {
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("suspend my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("suspend my introductions")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("suspending something else or a dated suspend is not the bare pause", () => {
    expect(participationCommand("suspend my phone")).toBeUndefined();
    expect(participationCommand("suspend my matches tomorrow")).toBeUndefined();
  });
});
