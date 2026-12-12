import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

type Mock = Awaited<ReturnType<typeof startMockServices>>;

let mock: Mock;
let baseUrl: string;

async function postJson(path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

type PostState = { id: string; platform: string; replies: number; comments: unknown[] };

async function postState(id: string): Promise<PostState> {
  const res = await fetch(`${baseUrl}/_mock/state/social`);
  expect(res.status).toBe(200);
  const state = (await res.json()) as { posts: PostState[] };
  const post = state.posts.find((p) => p.id === id);
  expect(post).toBeDefined();
  return post as PostState;
}

async function expectUnchanged(id: string, before: PostState) {
  const after = await postState(id);
  expect(after.comments).toHaveLength(before.comments.length);
  expect(after.replies).toBe(before.replies);
}

async function instagramPost() {
  const res = await postJson("/social/instagram/v21.0/178414/media", { caption: "a photo" });
  expect(res.status).toBe(200);
  return res.json.id as string;
}

async function tiktokVideo() {
  const res = await postJson("/social/tiktok/v2/post/publish/video/init", {
    post_info: { title: "a video" },
  });
  expect(res.status).toBe(200);
  return (res.json.data as { publish_id: string }).publish_id;
}

async function redditPost() {
  const res = await postJson("/social/reddit/api/submit", { sr: "nyc", title: "a thread" });
  expect(res.status).toBe(200);
  return ((res.json.json as { data: { id: string } }).data.id) as string;
}

async function linkedinPost() {
  const res = await postJson("/social/linkedin/v2/rest/posts", { commentary: "an update" });
  expect(res.status).toBe(201);
  return (res.json.id as string).replace("urn:li:share:", "");
}

async function xPost() {
  const res = await postJson("/social/x/2/tweets", { text: "a tweet" });
  expect(res.status).toBe(201);
  return (res.json.data as { id: string }).id;
}

describe("social comment platform scope", () => {
  beforeAll(async () => {
    mock = await startMockServices({ port: 0 });
    baseUrl = mock.baseUrl;
  });

  afterAll(async () => {
    await mock.close();
  });

  beforeEach(async () => {
    await postJson("/_mock/reset", {});
  });

  test("an Instagram comment on a TikTok video is refused", async () => {
    const videoId = await tiktokVideo();
    const before = await postState(videoId);
    const res = await postJson(`/social/instagram/v21.0/${videoId}/comments`, {
      message: "cross-platform",
    });
    expect(res.status).toBe(404);
    await expectUnchanged(videoId, before);
  });

  test("a TikTok reply on an Instagram photo is refused", async () => {
    const mediaId = await instagramPost();
    const before = await postState(mediaId);
    const res = await postJson("/social/tiktok/v2/comment/reply", {
      video_id: mediaId,
      text: "cross-platform",
    });
    expect(res.status).toBe(404);
    await expectUnchanged(mediaId, before);
  });

  test("a Reddit comment on a LinkedIn post is refused", async () => {
    const postId = await linkedinPost();
    const before = await postState(postId);
    const res = await postJson("/social/reddit/api/comment", {
      thing_id: `t3_${postId}`,
      text: "cross-platform",
    });
    expect(res.status).toBe(404);
    await expectUnchanged(postId, before);
  });

  test("a LinkedIn comment on a Reddit post is refused", async () => {
    const postId = await redditPost();
    const before = await postState(postId);
    const urn = encodeURIComponent(`urn:li:share:${postId}`);
    const res = await postJson(`/social/linkedin/v2/socialActions/${urn}/comments`, {
      message: { text: "cross-platform" },
    });
    expect(res.status).toBe(404);
    await expectUnchanged(postId, before);
  });

  test("an Instagram comment on an X tweet is refused", async () => {
    const tweetId = await xPost();
    const before = await postState(tweetId);
    const res = await postJson(`/social/instagram/v21.0/${tweetId}/comments`, {
      message: "cross-platform",
    });
    expect(res.status).toBe(404);
    await expectUnchanged(tweetId, before);
  });

  test("an inbound Instagram comment on a TikTok video is not recorded", async () => {
    const videoId = await tiktokVideo();
    const before = await postState(videoId);
    const res = await postJson("/_mock/social/inbound", {
      platform: "instagram",
      fromHandle: "someone",
      text: "cross-platform",
      kind: "comment",
      postId: videoId,
    });
    expect(res.status).toBe(200);
    await expectUnchanged(videoId, before);
  });

  test("same-platform comments still land", async () => {
    const mediaId = await instagramPost();
    const ig = await postJson(`/social/instagram/v21.0/${mediaId}/comments`, {
      message: "same platform",
    });
    expect(ig.status).toBe(200);
    expect((await postState(mediaId)).comments).toHaveLength(1);

    const videoId = await tiktokVideo();
    const tt = await postJson("/social/tiktok/v2/comment/reply", {
      video_id: videoId,
      text: "same platform",
    });
    expect(tt.status).toBe(200);
    expect((await postState(videoId)).comments).toHaveLength(1);

    const threadId = await redditPost();
    const rd = await postJson("/social/reddit/api/comment", {
      thing_id: `t3_${threadId}`,
      text: "same platform",
    });
    expect(rd.status).toBe(200);
    expect((await postState(threadId)).comments).toHaveLength(1);

    const shareId = await linkedinPost();
    const urn = encodeURIComponent(`urn:li:share:${shareId}`);
    const li = await postJson(`/social/linkedin/v2/socialActions/${urn}/comments`, {
      message: { text: "same platform" },
    });
    expect(li.status).toBe(201);
    expect((await postState(shareId)).comments).toHaveLength(1);
  });
});
