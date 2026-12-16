import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand halve suggestions", () => {
  test("halve reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("halve dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("halve work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("halve without a category opens nothing", () => {
    expect(participationCommand("halve my photos")).toBeUndefined();
    expect(participationCommand("halve sam")).toBeUndefined();
  });
});
