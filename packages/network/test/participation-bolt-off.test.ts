import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bolt off suggestions", () => {
  test("bolt off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bolt off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bolt off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("bolt off without a category opens nothing", () => {
    expect(participationCommand("bolt off my photos")).toBeUndefined();
    expect(participationCommand("bolt off sam")).toBeUndefined();
  });
});
