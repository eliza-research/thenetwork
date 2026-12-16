import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand door off suggestions", () => {
  test("door off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("door off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("door off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("door off without a category opens nothing", () => {
    expect(participationCommand("door off my photos")).toBeUndefined();
    expect(participationCommand("door off sam")).toBeUndefined();
  });
});
