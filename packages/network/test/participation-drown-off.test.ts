import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand drown off suggestions", () => {
  test("drown off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drown off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drown off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("drown off without a category opens nothing", () => {
    expect(participationCommand("drown off my photos")).toBeUndefined();
    expect(participationCommand("drown off sam")).toBeUndefined();
  });
});
