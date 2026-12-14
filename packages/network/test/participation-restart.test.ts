import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand restart", () => {
  test("restart resumes matching like resume", () => {
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("restart my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("restart matching")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("restart my introductions")).toEqual({ kind: "mode", pause: false });
  });

  test("restarting something else or a dated restart is not the bare resume", () => {
    expect(participationCommand("restart my phone")).toBeUndefined();
    expect(participationCommand("restart my matches tomorrow")).toBeUndefined();
  });
});
