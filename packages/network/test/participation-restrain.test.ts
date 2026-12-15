import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand restrain suggestions", () => {
  test("restrain reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("restrain dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("restrain work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("restrain without a category opens nothing", () => {
    expect(participationCommand("restrain my photos")).toBeUndefined();
    expect(participationCommand("restrain sam")).toBeUndefined();
  });
});
