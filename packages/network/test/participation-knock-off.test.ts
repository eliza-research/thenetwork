import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand knock off suggestions", () => {
  test("knock off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("knock off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("knock off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("knock off without a category opens nothing", () => {
    expect(participationCommand("knock off my photos")).toBeUndefined();
    expect(participationCommand("knock off sam")).toBeUndefined();
  });
});
