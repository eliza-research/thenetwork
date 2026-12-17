import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand snap off suggestions", () => {
  test("snap off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("snap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("snap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("snap off without a category opens nothing", () => {
    expect(participationCommand("snap off my photos")).toBeUndefined();
    expect(participationCommand("snap off sam")).toBeUndefined();
  });
});
