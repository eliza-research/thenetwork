import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand conceal off suggestions", () => {
  test("conceal off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("conceal off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("conceal off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("conceal off without a category opens nothing", () => {
    expect(participationCommand("conceal off my photos")).toBeUndefined();
    expect(participationCommand("conceal off sam")).toBeUndefined();
  });
});
