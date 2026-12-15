import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand close off suggestions", () => {
  test("close off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("close off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("close off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("close off without a category opens nothing", () => {
    expect(participationCommand("close off my photos")).toBeUndefined();
    expect(participationCommand("close off sam")).toBeUndefined();
  });
});
