import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quieten suggestions", () => {
  test("quieten reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quieten dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quieten work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("quieten without a category opens nothing", () => {
    expect(participationCommand("quieten my photos")).toBeUndefined();
    expect(participationCommand("quieten sam")).toBeUndefined();
  });
});
