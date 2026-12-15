import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand back off suggestions", () => {
  test("back off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("back off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("back off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("back off without a category opens nothing", () => {
    expect(participationCommand("back off my photos")).toBeUndefined();
    expect(participationCommand("back off sam")).toBeUndefined();
  });
});
