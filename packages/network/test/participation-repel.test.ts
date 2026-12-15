import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand repel suggestions", () => {
  test("repel reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("repel dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("repel work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("repel without a category opens nothing", () => {
    expect(participationCommand("repel my photos")).toBeUndefined();
    expect(participationCommand("repel sam")).toBeUndefined();
  });
});
