import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand forgo suggestions", () => {
  test("forgo reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forgo dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("forgo work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("forgo without a category opens nothing", () => {
    expect(participationCommand("forgo my photos")).toBeUndefined();
    expect(participationCommand("forgo sam")).toBeUndefined();
  });
});
