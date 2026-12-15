import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cease suggestions", () => {
  test("cease reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cease dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cease work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cease without a category opens nothing", () => {
    expect(participationCommand("cease my photos")).toBeUndefined();
    expect(participationCommand("cease sam")).toBeUndefined();
  });
});
