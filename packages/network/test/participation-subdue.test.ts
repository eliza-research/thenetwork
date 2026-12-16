import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand subdue suggestions", () => {
  test("subdue reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("subdue dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("subdue work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("subdue without a category opens nothing", () => {
    expect(participationCommand("subdue my photos")).toBeUndefined();
    expect(participationCommand("subdue sam")).toBeUndefined();
  });
});
