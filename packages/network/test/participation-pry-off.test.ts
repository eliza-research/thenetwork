import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pry off suggestions", () => {
  test("pry off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pry off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pry off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pry off without a category opens nothing", () => {
    expect(participationCommand("pry off my photos")).toBeUndefined();
    expect(participationCommand("pry off sam")).toBeUndefined();
  });
});
