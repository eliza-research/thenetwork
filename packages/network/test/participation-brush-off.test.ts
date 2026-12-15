import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand brush off suggestions", () => {
  test("brush off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("brush off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("brush off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("brush off without a category opens nothing", () => {
    expect(participationCommand("brush off my photos")).toBeUndefined();
    expect(participationCommand("brush off sam")).toBeUndefined();
  });
});
