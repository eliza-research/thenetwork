import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand disdain suggestions", () => {
  test("disdain reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disdain dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("disdain work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("disdain without a category opens nothing", () => {
    expect(participationCommand("disdain my photos")).toBeUndefined();
    expect(participationCommand("disdain sam")).toBeUndefined();
  });
});
