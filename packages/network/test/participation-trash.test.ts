import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand trash suggestions", () => {
  test("trash reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trash dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trash work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("trash without a category opens nothing", () => {
    expect(participationCommand("trash my photos")).toBeUndefined();
    expect(participationCommand("trash sam")).toBeUndefined();
  });
});
