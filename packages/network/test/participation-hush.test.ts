import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hush suggestions", () => {
  test("hush reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hush dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hush work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hush without a category opens nothing", () => {
    expect(participationCommand("hush my photos")).toBeUndefined();
    expect(participationCommand("hush sam")).toBeUndefined();
  });
});
