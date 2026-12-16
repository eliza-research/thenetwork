import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand criticize suggestions", () => {
  test("criticize reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("criticize dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("criticize work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("criticize without a category opens nothing", () => {
    expect(participationCommand("criticize my photos")).toBeUndefined();
    expect(participationCommand("criticize sam")).toBeUndefined();
  });
});
