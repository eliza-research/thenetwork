import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand break off suggestions", () => {
  test("break off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("break off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("break off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("break off without a category opens nothing", () => {
    expect(participationCommand("break off my photos")).toBeUndefined();
    expect(participationCommand("break off sam")).toBeUndefined();
  });
});
