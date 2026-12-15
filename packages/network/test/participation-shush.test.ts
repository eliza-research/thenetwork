import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shush suggestions", () => {
  test("shush reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shush dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shush work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shush without a category opens nothing", () => {
    expect(participationCommand("shush my photos")).toBeUndefined();
    expect(participationCommand("shush sam")).toBeUndefined();
  });
});
