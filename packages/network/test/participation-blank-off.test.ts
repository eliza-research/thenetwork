import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blank off suggestions", () => {
  test("blank off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blank off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blank off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blank off without a category opens nothing", () => {
    expect(participationCommand("blank off my photos")).toBeUndefined();
    expect(participationCommand("blank off sam")).toBeUndefined();
  });
});
