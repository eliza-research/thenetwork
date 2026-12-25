import { expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

test("a caller clearing a MatchRun result does not clear the run's own index or caches", () => {
  const id = "member";
  const input = emptyInput();
  input.members.push(baseMember(id));
  input.facets.push(facet(id, 0, "goal", "Meet people in my field", ["lane:Intro"], "matchable"));
  const world = new World(input, resolveConfig({}), localEmbed);

  const profiles = world.match.profilesOf(id);
  expect(profiles.length).toBeGreaterThan(0);
  (profiles as unknown[]).length = 0;
  expect(world.match.profilesOf(id).length).toBeGreaterThan(0);
  expect(world.match.profileIn(id, "Intro")).toBeDefined();

  const lane = world.match.profilesOf(id)[0]!.lane;
  const edges = world.match.edges(lane);
  const edgeCount = edges.length;
  (edges as unknown[]).length = 0;
  expect(world.match.edges(lane)).toHaveLength(edgeCount);

  const circles = world.match.circles(lane);
  const circleCount = circles.length;
  (circles as unknown[]).length = 0;
  expect(world.match.circles(lane)).toHaveLength(circleCount);
});
