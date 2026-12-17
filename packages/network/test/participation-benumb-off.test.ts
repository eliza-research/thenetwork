import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand benumb off suggestions", () => {
  test("benumb off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("benumb off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("benumb off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("benumb off without a category opens nothing", () => {
    expect(participationCommand("benumb off my photos")).toBeUndefined();
    expect(participationCommand("benumb off sam")).toBeUndefined();
  });
});
