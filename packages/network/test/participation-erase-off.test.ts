import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand erase off suggestions", () => {
  test("erase off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("erase off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("erase off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("erase off without a category opens nothing", () => {
    expect(participationCommand("erase off my photos")).toBeUndefined();
    expect(participationCommand("erase off sam")).toBeUndefined();
  });
});
