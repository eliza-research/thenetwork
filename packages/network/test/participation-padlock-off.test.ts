import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand padlock off suggestions", () => {
  test("padlock off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("padlock off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("padlock off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("padlock off without a category opens nothing", () => {
    expect(participationCommand("padlock off my photos")).toBeUndefined();
    expect(participationCommand("padlock off sam")).toBeUndefined();
  });
});
