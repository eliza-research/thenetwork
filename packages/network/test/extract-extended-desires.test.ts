import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";
describe("extractProfile extended desires", () => {
  test("case", () => {
    expect(extractProfile("I am looking for a housemate").desireIds).toContain("coliving_roommate");
    expect(extractProfile("I want a language exchange partner").desireIds).toContain("language_tandem");
    expect(extractProfile("I want an accountability partner").desireIds).toContain("habit_accountability");
    expect(extractProfile("I want to join a reading salon").desireIds).toContain("intellectual_salon");
    expect(extractProfile("I want to join a community woodshop").desireIds).toContain("craft_maker_guild");
    expect(extractProfile("I want to join an urbanism group").desireIds).toContain("civic_action_coalition");
    expect(extractProfile("I don't want a housemate").desireIds).not.toContain("coliving_roommate");
  });
});
