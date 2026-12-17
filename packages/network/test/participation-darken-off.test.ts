import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand darken off suggestions", () => {
  test("darken off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("darken off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("darken off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("darken off without a category opens nothing", () => {
    expect(participationCommand("darken off my photos")).toBeUndefined();
    expect(participationCommand("darken off sam")).toBeUndefined();
  });
});
