import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unfreeze", () => {
  test("unfreeze resumes matching like resume and unpause", () => {
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unfreeze my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unfreeze matching")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unfreeze my introductions")).toEqual({ kind: "mode", pause: false });
  });

  test("unfreezing something else or a dated unfreeze is not the bare resume", () => {
    expect(participationCommand("unfreeze my phone")).toBeUndefined();
    expect(participationCommand("unfreeze my matches tomorrow")).toBeUndefined();
  });
});
