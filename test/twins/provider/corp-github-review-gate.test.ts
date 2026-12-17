import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

describe("corp github review gate", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("does not treat a COMMENT review as approval for a Tier-2 merge", async () => {
    const send = async (method: string, path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const gh = "/mock/corp/github/repos/thenetwork/core";

    const prRes = await send("POST", `${gh}/pulls`, {
      title: "Tighten billing invariant",
      changedPaths: ["packages/platform/src/billing.ts"],
    });
    expect(prRes.status).toBe(201);
    const pr = prRes.json.pull_request as Record<string, unknown>;
    const prNum = Number(pr.number);
    const headSha = String(pr.headSha);
    expect((pr.protectedPaths as string[]).length).toBe(1);

    const chk = await send("POST", `${gh}/check-runs`, {
      head_sha: headSha,
      name: "formal-gates",
      status: "completed",
      conclusion: "success",
    });
    expect(chk.status).toBe(201);

    const comment = await send("POST", `${gh}/pulls/${prNum}/reviews`, {
      reviewer: "maintainer",
      event: "COMMENT",
      body: "Looks interesting.",
    });
    expect(comment.status).toBe(201);
    const reviews = (comment.json.pull_request as Record<string, unknown>).reviews as Array<
      Record<string, unknown>
    >;
    expect(reviews[reviews.length - 1]?.state).toBe("COMMENTED");

    const mergeAfterComment = await send("PUT", `${gh}/pulls/${prNum}/merge`, {});
    expect(mergeAfterComment.status).toBe(403);
    expect(mergeAfterComment.json.code).toBe("CODEOWNERS_REVIEW_REQUIRED");

    const unknown = await send("POST", `${gh}/pulls/${prNum}/reviews`, {
      reviewer: "maintainer",
      event: "LGTM",
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json.code).toBe("INVALID_REVIEW_EVENT");

    await send("POST", `${gh}/pulls/${prNum}/reviews`, { reviewer: "maintainer", event: "APPROVED" });
    await send("POST", `${gh}/pulls/${prNum}/reviews`, {
      reviewer: "maintainer",
      event: "CHANGES_REQUESTED",
    });
    const mergeAfterChanges = await send("PUT", `${gh}/pulls/${prNum}/merge`, {});
    expect(mergeAfterChanges.status).toBe(403);
    expect(mergeAfterChanges.json.code).toBe("CODEOWNERS_REVIEW_REQUIRED");

    await send("POST", `${gh}/pulls/${prNum}/reviews`, { reviewer: "maintainer", event: "APPROVED" });
    const merged = await send("PUT", `${gh}/pulls/${prNum}/merge`, {});
    expect(merged.status).toBe(200);
    expect(merged.json.merged).toBe(true);
  });
});
