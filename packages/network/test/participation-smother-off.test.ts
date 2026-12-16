import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand smother off suggestions", () => {
  test("smother off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("smother off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("smother off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("smother off without a category opens nothing", () => {
    expect(participationCommand("smother off my photos")).toBeUndefined();
    expect(participationCommand("smother off sam")).toBeUndefined();
  });
});
