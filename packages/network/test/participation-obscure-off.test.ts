import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand obscure off suggestions", () => {
  test("obscure off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("obscure off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("obscure off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("obscure off without a category opens nothing", () => {
    expect(participationCommand("obscure off my photos")).toBeUndefined();
    expect(participationCommand("obscure off sam")).toBeUndefined();
  });
});
