import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tear off suggestions", () => {
  test("tear off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tear off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tear off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("tear off without a category opens nothing", () => {
    expect(participationCommand("tear off my photos")).toBeUndefined();
    expect(participationCommand("tear off sam")).toBeUndefined();
  });
});
