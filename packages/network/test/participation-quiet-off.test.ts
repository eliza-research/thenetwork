import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quiet off suggestions", () => {
  test("quiet off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quiet off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quiet off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("quiet off without a category opens nothing", () => {
    expect(participationCommand("quiet off my photos")).toBeUndefined();
    expect(participationCommand("quiet off sam")).toBeUndefined();
  });
});
