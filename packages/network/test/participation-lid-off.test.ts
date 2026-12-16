import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lid off suggestions", () => {
  test("lid off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lid off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lid off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("lid off without a category opens nothing", () => {
    expect(participationCommand("lid off my photos")).toBeUndefined();
    expect(participationCommand("lid off sam")).toBeUndefined();
  });
});
