import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deaden off suggestions", () => {
  test("deaden off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deaden off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deaden off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deaden off without a category opens nothing", () => {
    expect(participationCommand("deaden off my photos")).toBeUndefined();
    expect(participationCommand("deaden off sam")).toBeUndefined();
  });
});
