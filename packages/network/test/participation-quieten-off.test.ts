import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quieten off suggestions", () => {
  test("quieten off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quieten off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quieten off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("quieten off without a category opens nothing", () => {
    expect(participationCommand("quieten off my photos")).toBeUndefined();
    expect(participationCommand("quieten off sam")).toBeUndefined();
  });
});
