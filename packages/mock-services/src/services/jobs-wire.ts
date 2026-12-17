import type { SeedHnComment, SeedJob } from "../seeds/types.ts";

type Posting = Pick<SeedJob, "id" | "title" | "location" | "team" | "description" | "url" | "postedAtMs">;

function ashbyAmount(value: string, suffix: string | undefined): number {
  const amount = Number.parseFloat(value.replace(/,/g, ""));
  const unit = (suffix ?? "").toLowerCase();
  return unit === "k" ? amount * 1_000 : unit === "m" ? amount * 1_000_000 : amount;
}
function ashbySalaryRange(summary: string): { minValue: number; maxValue: number } | null {
  const range = /\$\s*([\d,]+(?:\.\d+)?)\s*([kKmM])?\s*(?:-|\u2013|\u2014|to)\s*\$?\s*([\d,]+(?:\.\d+)?)\s*([kKmM])?/.exec(summary);
  if (range) {
    const minValue = ashbyAmount(range[1]!, range[2] ?? range[4]);
    const maxValue = ashbyAmount(range[3]!, range[4] ?? range[2]);
    return minValue > 0 && maxValue >= minValue ? { minValue, maxValue } : null;
  }
  const single = /\$\s*([\d,]+(?:\.\d+)?)\s*([kKmM])?/.exec(summary);
  if (!single) return null;
  const value = ashbyAmount(single[1]!, single[2]);
  return value > 0 ? { minValue: value, maxValue: value } : null;
}
function ashbySalarySummary(value: number): string {
  return value >= 1_000 ? `$${Number((value / 1_000).toFixed(1))}K` : `$${value}`;
}
function ashbyCompensation(id: string, summary: string) {
  const range = ashbySalaryRange(summary);
  const scrapeable = range ? `${ashbySalarySummary(range.minValue)} - ${ashbySalarySummary(range.maxValue)}` : summary;
  const salary = range ? { compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: range.minValue, maxValue: range.maxValue } : null;
  return {
    compensationTierSummary: summary,
    scrapeableCompensationSalarySummary: scrapeable,
    compensationTiers: salary ? [{ id: `${id}-compensation-tier`, tierSummary: summary, title: "Tier 1", additionalInformation: null, components: [{ id: `${id}-salary-component`, summary: scrapeable, ...salary }] }] : [],
    summaryComponents: salary ? [salary] : [],
  };
}

export function greenhouseJob(j: Posting & Pick<SeedJob, "company">, includeContent: boolean, idx: number) {
  const parsedNum = Number.parseInt(j.id.replace(/\D+/g, ""), 10);
  const numericId = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 4_000_000 + idx + 1;
  const iso = new Date(j.postedAtMs).toISOString();
  return {
    id: numericId,
    internal_job_id: numericId + 100_000,
    title: j.title,
    location: { name: j.location },
    ...(includeContent ? {
      content: `<p>${j.description}</p>`,
      departments: [{ name: j.team }],
    } : {}),
    absolute_url: j.url,
    updated_at: iso,
    first_published: iso,
    language: "en",
    company_name: j.company,
    data_compliance: [
      {
        type: "gdpr",
        requires_consent: false,
        requires_processing_consent: false,
        requires_retention_consent: false,
        retention_period: null,
        demographic_data_consent_applies: false,
      },
    ],
  };
}

export function leverPosting(j: Posting & Pick<SeedJob, "remote">, allLocations = [j.location]) {
  return {
    id: j.id,
    text: j.title,
    categories: {
      location: j.location,
      allLocations,
      team: j.team,
      commitment: "Full-time",
    },
    country: "US",
    workplaceType: j.remote ? "remote" : "hybrid",
    opening: `<p>${j.description}</p>`,
    openingPlain: j.description,
    description: `<p>${j.description}</p>`,
    descriptionPlain: j.description,
    descriptionBody: `<p>${j.description}</p>`,
    descriptionBodyPlain: j.description,
    additional: "",
    additionalPlain: "",
    lists: [{ text: "Requirements", content: `<li>${j.description}</li>` }],
    hostedUrl: j.url,
    applyUrl: `${j.url}/apply`,
    createdAt: j.postedAtMs,
  };
}

export function ashbyJob(j: Posting & Pick<SeedJob, "remote" | "compensation">, includeComp: boolean) {
  return {
    id: j.id,
    title: j.title,
    location: j.location,
    department: j.team,
    team: j.team,
    employmentType: "FullTime",
    workplaceType: j.remote ? "Remote" : "Hybrid",
    isListed: true,
    address: {
      postalAddress: {
        addressLocality: j.location,
        addressCountry: "US",
      },
    },
    secondaryLocations: [
      {
        location: "United States",
        address: { postalAddress: { addressCountry: "US" } },
      },
    ],
    descriptionHtml: `<p>${j.description}</p>`,
    descriptionPlain: j.description,
    jobUrl: j.url,
    applyUrl: `${j.url}/application`,
    publishedAt: new Date(j.postedAtMs).toISOString(),
    isRemote: j.remote,
    ...(includeComp && j.compensation
      ? { compensation: ashbyCompensation(j.id, j.compensation) }
      : {}),
  };
}

function matchesHnNumericFilters(item: { createdAtMs: number; points: number }, rawFilters: string): boolean {
  if (!rawFilters.trim()) return true;
  const clauses = rawFilters.split(",").map((s) => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    const m = /^(created_at_i|points)\s*(>=|<=|>|<|=)\s*(\d+(?:\.\d+)?)$/.exec(clause);
    if (!m) continue;
    const field = m[1]!;
    const op = m[2]!;
    const target = Number(m[3]!);
    const val = field === "created_at_i" ? Math.floor(item.createdAtMs / 1000) : item.points;
    if (op === ">" && !(val > target)) return false;
    if (op === ">=" && !(val >= target)) return false;
    if (op === "<" && !(val < target)) return false;
    if (op === "<=" && !(val <= target)) return false;
    if (op === "=" && !(val === target)) return false;
  }
  return true;
}

export function buildHnAlgoliaSearchPayload(
  allComments: readonly SeedHnComment[],
  url: URL,
  defaultLimit = 10,
): {
  hits: Array<Record<string, unknown>>;
  nbHits: number;
  page: number;
  nbPages: number;
  hitsPerPage: number;
  exhaustiveNbHits: boolean;
  exhaustiveTypo: boolean;
  exhaustive: { nbHits: boolean; typo: boolean };
  query: string;
  params: string;
  processingTimeMS: number;
  serverTimeMS: number;
  processingTimingsMS: Record<string, unknown>;
} {
  const query = (url.searchParams.get("query") ?? "").trim();
  const tagsParam = (url.searchParams.get("tags") ?? "").trim().toLowerCase();
  const numericFilters = (url.searchParams.get("numericFilters") ?? "").trim();
  const hitsPerPage = Math.max(
    1,
    Math.min(50, Number(url.searchParams.get("hitsPerPage") ?? url.searchParams.get("limit") ?? defaultLimit) || defaultLimit),
  );
  const page = Math.max(0, Math.floor(Number(url.searchParams.get("page") ?? "0") || 0));
  const qLower = query.toLowerCase();
  const isByDate = url.pathname.includes("search_by_date");

  const wantsStoryOnly =
    tagsParam.length > 0 &&
    tagsParam.includes("story") &&
    !tagsParam.includes("comment") &&
    !/story_\d+/.test(tagsParam);

  const popularStory = !tagsParam && !isByDate && allComments.some(c => c.storyTitle.toLowerCase().includes(qLower));
  if (wantsStoryOnly || popularStory) {
    const storiesById = new Map<
      number,
      { storyId: number; storyTitle: string; threadKind: "hiring" | "seeking"; createdAtMs: number; points: number; children: number[] }
    >();
    for (const c of allComments) {
      const prev = storiesById.get(c.storyId);
      if (!prev) {
        storiesById.set(c.storyId, {
          storyId: c.storyId,
          storyTitle: c.storyTitle,
          threadKind: c.threadKind,
          createdAtMs: c.createdAtMs,
          points: Math.max(100, c.points * 10),
          children: [Number(c.objectID)],
        });
      } else {
        prev.children.push(Number(c.objectID));
        if (c.createdAtMs > prev.createdAtMs) prev.createdAtMs = c.createdAtMs;
      }
    }
    let stories = [...storiesById.values()].filter((s) => matchesHnNumericFilters(s, numericFilters));
    if (qLower) {
      const qTokens = qLower
        .split(/[\s,]+/)
        .filter((t) => t.length >= 2 && t !== "or" && t !== "and");
      const filteredStories = stories.filter((s) =>
        qTokens.every((tok) => s.storyTitle.toLowerCase().includes(tok)),
      );
      if (filteredStories.length > 0) stories = filteredStories;
    }
    stories.sort((a, b) => (isByDate ? b.createdAtMs - a.createdAtMs : b.points - a.points));
    const total = stories.length;
    const slice = stories.slice(page * hitsPerPage, (page + 1) * hitsPerPage);
    const hits = slice.map((s) => {
      const iso = new Date(s.createdAtMs).toISOString();
      const link = `https://news.ycombinator.com/item?id=${s.storyId}`;
      const matchedWords = qLower.split(/\s+/).filter(word => word && s.storyTitle.toLowerCase().includes(word));
      return {
        objectID: String(s.storyId),
        story_id: s.storyId,
        title: s.storyTitle,
        author: "whoishiring",
        url: link,
        points: s.points,
        num_comments: s.children.length,
        children: s.children,
        created_at_i: Math.floor(s.createdAtMs / 1000),
        created_at: iso,
        updated_at: iso,
        _tags: ["story", "ask_hn", "author_whoishiring", `story_${s.storyId}`],
        _highlightResult: {
          title: { value: s.storyTitle, matchLevel: matchedWords.length ? "full" : "none", matchedWords, fullyHighlighted: false },
          url: { value: link, matchLevel: "none", matchedWords: [] },
          author: { value: "whoishiring", matchLevel: "none", matchedWords: [] },
        },
      };
    });
    return {
      hits,
      nbHits: total,
      page,
      nbPages: Math.max(1, Math.ceil(total / hitsPerPage)),
      hitsPerPage,
      exhaustiveNbHits: true,
      exhaustiveTypo: true,
      exhaustive: { nbHits: true, typo: true },
      query,
      params: url.search.replace(/^\?/, ""),
      processingTimeMS: 1,
      serverTimeMS: 1,
      processingTimingsMS: { _request: { roundTrip: 1 }, fetch: { query: 1, scanning: 0, total: 1 }, total: 1 },
    };
  }

  const storyTagMatch = /story_(\d+)/.exec(tagsParam);
  const filterStoryId = storyTagMatch ? Number(storyTagMatch[1]) : null;
  const wantsSeeking = qLower.includes("wants to be hired") || qLower.includes("seeking");
  const wantsHiring = qLower.includes("who is hiring") || qLower.includes("hiring");
  const tokens = qLower
    .replace(/who(?:'s| is)? hiring|who wants to be hired/g, " ")
    .split(/[\s,]+/)
    .filter((t) => t.length >= 2 && t !== "or");

  let pool = allComments.filter((c) => matchesHnNumericFilters(c, numericFilters));
  if (filterStoryId !== null) {
    pool = pool.filter((c) => c.storyId === filterStoryId);
  } else if (wantsSeeking) {
    pool = pool.filter((c) => c.threadKind === "seeking");
  } else if (wantsHiring) {
    pool = pool.filter((c) => c.threadKind === "hiring");
  }
  const matched = pool.filter((c) => {
    if (tokens.length === 0) return true;
    const hay = `${c.city} ${c.title} ${c.commentText} ${c.storyTitle} ${c.author}`.toLowerCase();
    return tokens.some((t) => hay.includes(t));
  });
  const chosenPool = matched.length > 0 ? matched : pool;
  chosenPool.sort((a, b) => (isByDate ? b.createdAtMs - a.createdAtMs : b.points - a.points));
  const total = chosenPool.length;
  const chosen = chosenPool.slice(page * hitsPerPage, (page + 1) * hitsPerPage);
  const hits = chosen.map((c) => {
    const iso = new Date(c.createdAtMs).toISOString();
    return {
      objectID: c.objectID,
      story_id: c.storyId,
      story_title: c.storyTitle,
      title: c.title,
      author: c.author,
      comment_text: c.commentText,
      url: c.url,
      points: c.points,
      num_comments: 1,
      children: [c.storyId],
      created_at_i: Math.floor(c.createdAtMs / 1000),
      created_at: iso,
      updated_at: iso,
      _tags: ["comment", `author_${c.author}`, `story_${c.storyId}`],
      _highlightResult: {
        author: { value: c.author, matchLevel: "none", matchedWords: [] },
        title: { value: c.title, matchLevel: "none", matchedWords: [], fullyHighlighted: false },
        story_text: { value: c.commentText, matchLevel: "none", matchedWords: [], fullyHighlighted: false },
        url: { value: c.url, matchLevel: "none", matchedWords: [] },
      },
    };
  });
  return {
    hits,
    nbHits: total,
    page,
    nbPages: Math.max(1, Math.ceil(total / hitsPerPage)),
    hitsPerPage,
    exhaustiveNbHits: true,
    exhaustiveTypo: true,
    exhaustive: { nbHits: true, typo: true },
    query,
    params: url.search.replace(/^\?/, ""),
    processingTimeMS: 1,
    serverTimeMS: 1,
    processingTimingsMS: { _request: { roundTrip: 1 }, fetch: { query: 1, scanning: 0, total: 1 }, total: 1 },
  };
}
