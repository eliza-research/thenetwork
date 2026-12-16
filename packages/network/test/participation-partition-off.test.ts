import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand partition off suggestions", () => {
  test("partition off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("partition off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("partition off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("partition off without a category opens nothing", () => {
    expect(participationCommand("partition off my photos")).toBeUndefined();
    expect(participationCommand("partition off sam")).toBeUndefined();
  });
});
