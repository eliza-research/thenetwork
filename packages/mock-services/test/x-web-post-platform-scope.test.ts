import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

const SESSION_HEADERS = { "x-mock-session": "x-web-post-platform-scope" };

describe("x web post platform scope", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop();
  });

  async function jsonRequest(method: string, path: string, body: unknown = {}) {
    const response = await fetch(`${mock.url}${path}`, {
      method,
      headers: { ...SESSION_HEADERS, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  }

  async function formRequest(method: string, path: string, fields?: Record<string, string>) {
    const response = await fetch(`${mock.url}${path}`, {
      method,
      headers: {
        ...SESSION_HEADERS,
        ...(fields ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      body: fields ? new URLSearchParams(fields).toString() : undefined,
    });
    return { status: response.status, text: await response.text() };
  }

  async function tiktokCommentCount(videoId: string): Promise<number> {
    const { status, data } = await jsonRequest("POST", "/social/tiktok/v2/video/query", {
      filters: { video_ids: [videoId] },
    });
    expect(status).toBe(200);
    return data.data.videos[0].comment_count;
  }

  it("does not serve or reply to a TikTok post through the x web twin", async () => {
    const seed = await jsonRequest("POST", "/_mock/seed", {
      profile: "default",
      cities: ["nyc", "sf", "la", "chicago", "miami"],
    });
    expect(seed.status).toBe(200);

    const created = await jsonRequest(
      "POST",
      "/social/tiktok/v2/post/publish/video/init",
      { post_info: { title: "Day in the life in NYC" } },
    );
    expect(created.status).toBe(200);
    const videoId = created.data.data.publish_id as string;
    expect(videoId.startsWith("tiktok_post_")).toBe(true);
    const baseline = await tiktokCommentCount(videoId);

    const detail = await formRequest("GET", `/web/x/post/${videoId}`);
    expect(detail.status).toBe(404);
    expect(detail.text).toContain("Post not found");

    const reply = await formRequest("POST", `/web/x/post/${videoId}`, {
      text: "A reply that should not land on TikTok",
    });
    expect(reply.status).toBe(404);
    expect(await tiktokCommentCount(videoId)).toBe(baseline);
  });

  it("does not serve an Instagram post through the x web twin", async () => {
    const created = await jsonRequest("POST", "/social/instagram/v21.0/ig_1/media", {
      caption: "Sunset over the Hudson",
    });
    expect(created.status).toBe(200);
    const postId = created.data.id as string;
    expect(postId.startsWith("instagram_post_")).toBe(true);

    const detail = await formRequest("GET", `/web/x/post/${postId}`);
    expect(detail.status).toBe(404);
    expect(detail.text).toContain("Post not found");
  });

  it("still serves and replies to an x post", async () => {
    const posted = await formRequest("POST", "/web/x/search", {
      text: "Hello from the x twin",
    });
    expect(posted.status).toBe(200);

    const search = await formRequest("GET", "/web/x/search");
    expect(search.status).toBe(200);
    const match = search.text.match(/\/web\/x\/post\/([^"]+)/);
    expect(match).not.toBeNull();
    const postId = match![1];
    expect(postId.startsWith("tw_")).toBe(true);

    const detail = await formRequest("GET", `/web/x/post/${postId}`);
    expect(detail.status).toBe(200);
    expect(detail.text).toContain("Hello from the x twin");

    const reply = await formRequest("POST", `/web/x/post/${postId}`, {
      text: "A reply on the x twin",
    });
    expect(reply.status).toBe(200);
    expect(reply.text).toContain("Reply posted.");

    const after = await formRequest("GET", `/web/x/post/${postId}`);
    expect(after.status).toBe(200);
    expect(after.text).toContain("A reply on the x twin");
  });
});
