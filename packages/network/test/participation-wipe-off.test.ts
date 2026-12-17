import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wipe off suggestions", () => {
  test("wipe off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wipe off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wipe off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("wipe off without a category opens nothing", () => {
    expect(participationCommand("wipe off my photos")).toBeUndefined();
    expect(participationCommand("wipe off sam")).toBeUndefined();
  });
});
