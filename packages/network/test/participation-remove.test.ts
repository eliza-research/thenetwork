import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand remove suggestions", () => {
  test("remove reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("remove dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("remove work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("remove without a category opens nothing", () => {
    expect(participationCommand("remove my photos")).toBeUndefined();
    expect(participationCommand("remove sam")).toBeUndefined();
  });
});
