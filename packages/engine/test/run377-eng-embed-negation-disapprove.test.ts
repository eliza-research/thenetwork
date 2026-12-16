import { describe, expect, test } from "vitest";
import { cosine, localEmbed, tokenize } from "../src/embed.ts";

describe("eng-embed-negation-disapprove", () => {
  test("eng-embed-negation-disapprove", () => {
    expect(cosine(localEmbed("disapprove coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disapprove coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disapproves coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disapproves coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disapproved coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disapproved coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("disapproving coffee"), localEmbed("no coffee"))).toBeGreaterThan(cosine(localEmbed("disapproving coffee"), localEmbed("coffee")));
    expect(cosine(localEmbed("coffee"), localEmbed("coffee"))).toBe(1);
  });
});
