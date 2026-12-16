import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand weaken suggestions", () => {
  test("weaken reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("weaken dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("weaken work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("weaken without a category opens nothing", () => {
    expect(participationCommand("weaken my photos")).toBeUndefined();
    expect(participationCommand("weaken sam")).toBeUndefined();
  });
});
