import { describe, expect, test } from "vitest";
import { slopJudgeContext } from "../src/packs/dating/judge.ts";
import { slopOptions } from "../src/packs/dating/options.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";

describe("eng-dating-judge-shared-interests-dedupe", () => {
  test("eng-dating-judge-shared-interests-dedupe", () => {
    const input = emptyInput(1000);
    for (const id of ["a", "b"]) { input.members.push(baseMember(id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } })); input.facets.push(facet(id, 0, "interest", "climbing", ["climbing"]), facet(id, 1, "interest", "climbing again", ["climbing"])); }
    const w = { input, pack: { geo: { markets: () => ["nyc"] } }, cfg: {} } as never;
    const out = slopJudgeContext(w, { participants: ["a", "b"] } as never, slopOptions());
    expect((out.context as { shared_interests: string[] }).shared_interests).toEqual(["climbing"]);
  });
});
