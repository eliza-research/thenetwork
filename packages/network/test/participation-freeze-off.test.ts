import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand freeze off suggestions", () => {
  test("freeze off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("freeze off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("freeze off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("freeze off without a category opens nothing", () => {
    expect(participationCommand("freeze off my photos")).toBeUndefined();
    expect(participationCommand("freeze off sam")).toBeUndefined();
  });
});
