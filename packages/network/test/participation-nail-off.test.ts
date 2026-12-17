import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand nail off suggestions", () => {
  test("nail off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("nail off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("nail off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("nail off without a category opens nothing", () => {
    expect(participationCommand("nail off my photos")).toBeUndefined();
    expect(participationCommand("nail off sam")).toBeUndefined();
  });
});
