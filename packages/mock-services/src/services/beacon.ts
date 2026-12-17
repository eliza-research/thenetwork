import { jsonResponse, parseJsonBody, sha256Hex, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { BeaconEventRecord, DubLinkRecord } from "../state.ts";

function sanitizeBeaconEvent(
  ctx: ServiceContext,
  raw: Record<string, unknown>,
): BeaconEventRecord {
  const nowMs = ctx.registry.clock.now();
  const id = ctx.registry.nextId(ctx.state, "bcn");
  const sessionSeed = strField(raw, "sessionHash") || strField(raw, "session_hash") || id;
  return {
    id,
    atMs: nowMs,
    brand: strField(raw, "brand", "ntwrk").toLowerCase(),
    city: strField(raw, "city", "nyc").toLowerCase(),
    event: strField(raw, "event", "page_view").toLowerCase(),
    path: strField(raw, "path", "/").slice(0, 200),
    referrer: strField(raw, "referrer", "direct").slice(0, 200),
    utmSource: strField(raw, "utmSource") || strField(raw, "utm_source") || "direct",
    utmCampaign: strField(raw, "utmCampaign") || strField(raw, "utm_campaign") || "",
    armId: strField(raw, "armId") || strField(raw, "arm_id") || "",
    qrBatchCode: strField(raw, "qrBatchCode") || strField(raw, "qr_batch_code") || "",
    desireLane: strField(raw, "desireLane") || strField(raw, "desire_lane") || "",
    sessionHash: sha256Hex(`${ctx.state.sessionId}:${sessionSeed}`).slice(0, 24),
    ...(strField(raw, "referrerCode") || strField(raw, "referrer_code")
      ? { referrerCode: strField(raw, "referrerCode") || strField(raw, "referrer_code") }
      : {}),
  };
}

function parseDubTags(body: Record<string, unknown>): string[] | undefined {
  const collected: string[] = [];
  let sawAny = false;
  for (const field of [body.tagIds, body.tagNames, body.tags]) {
    if (Array.isArray(field)) {
      sawAny = true;
      for (const item of field) {
        const s = typeof item === "string" ? item.trim() : item && typeof item === "object" && "name" in (item as Record<string, unknown>) ? String((item as Record<string, unknown>).name).trim() : String(item).trim();
        if (s && !collected.includes(s)) collected.push(s);
      }
    } else if (typeof field === "string" && field.trim()) {
      sawAny = true;
      const s = field.trim();
      if (!collected.includes(s)) collected.push(s);
    }
  }
  return sawAny ? collected : undefined;
}

function serializeDubTag(name: string): { id: string; name: string; color: string } {
  return {
    id: `tag_${sha256Hex(name).slice(0, 12)}`,
    name,
    color: "blue",
  };
}

function serializeDubLink(link: DubLinkRecord): Record<string, unknown> {
  const tagObjects = link.tags.map(serializeDubTag);
  return {
    ...link,
    url: link.destinationUrl,
    tags: tagObjects,
    tagIds: tagObjects.map((t) => t.id),
    tagNames: link.tags,
    createdAt: new Date(link.createdAtMs).toISOString(),
    updatedAt: new Date(link.updatedAtMs).toISOString(),
  };
}

function resolveDubLink(ctx: ServiceContext, rawId: string): DubLinkRecord | undefined {
  const direct = ctx.state.dubLinks.get(rawId);
  if (direct) return direct;
  if (rawId.startsWith("ext_")) {
    const extId = rawId.slice(4);
    for (const link of ctx.state.dubLinks.values()) {
      if (link.externalId === extId) return link;
    }
  }
  return undefined;
}

export async function handleBeaconAndDubRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  if (path === "/beacon/v1/events" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const list = Array.isArray(body.events)
      ? (body.events as Array<Record<string, unknown>>)
      : [body];
    const accepted: BeaconEventRecord[] = [];
    for (const item of list.slice(0, 100)) {
      if (!item || typeof item !== "object") continue;
      if (item.minor === true || item.isMinor === true) continue;
      const ev = sanitizeBeaconEvent(ctx, item);
      ctx.state.beaconEvents.push(ev);
      accepted.push(ev);
    }
    if (ctx.state.beaconEvents.length > 50_000) {
      ctx.state.beaconEvents.splice(0, ctx.state.beaconEvents.length - 50_000);
    }
    return {
      service: "beacon",
      response: jsonResponse({ ok: true, accepted: accepted.length, ids: accepted.map((e) => e.id) }, 202),
      requestSummary: { count: list.length },
      responseSummary: { accepted: accepted.length },
    };
  }

  if (path === "/beacon/v1/query" && req.method === "GET") {
    const brand = url.searchParams.get("brand")?.toLowerCase();
    const city = url.searchParams.get("city")?.toLowerCase();
    const event = url.searchParams.get("event")?.toLowerCase();
    const utmCampaign = url.searchParams.get("utmCampaign") ?? url.searchParams.get("utm_campaign") ?? undefined;
    const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit") ?? 500) || 500));

    const filtered = ctx.state.beaconEvents.filter(
      (e) =>
        (!brand || e.brand === brand) &&
        (!city || e.city === city) &&
        (!event || e.event === event) &&
        (!utmCampaign || e.utmCampaign === utmCampaign),
    );
    const byEvent: Record<string, number> = {};
    const byBrand: Record<string, number> = {};
    for (const e of filtered) {
      byEvent[e.event] = (byEvent[e.event] ?? 0) + 1;
      byBrand[e.brand] = (byBrand[e.brand] ?? 0) + 1;
    }
    return {
      service: "beacon",
      response: jsonResponse({
        total: filtered.length,
        byEvent,
        byBrand,
        events: filtered.slice(-limit),
      }),
      responseSummary: { total: filtered.length },
    };
  }

  if (path === "/ops/dub/links" && req.method === "GET") {
    const externalId = url.searchParams.get("externalId");
    const key = url.searchParams.get("key");
    const links = [...ctx.state.dubLinks.values()]
      .filter((l) => (!externalId || l.externalId === externalId) && (!key || l.key === key))
      .map(serializeDubLink);
    return {
      service: "dub",
      response: jsonResponse(links, 200),
      responseSummary: { count: links.length },
    };
  }

  if (path === "/ops/dub/links" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const destinationUrl = strField(body, "url");
    if (!destinationUrl) {
      return { service: "dub", response: jsonResponse({ error: "url is required" }, 400) };
    }
    const domain = strField(body, "domain", "go.ntwrk.party");
    const slug = strField(body, "key") || ctx.registry.nextId(ctx.state, "slug");
    if (ctx.state.dubBySlug.has(slug)) {
      return { service: "dub", response: jsonResponse({ error: `link key '${slug}' is already in use` }, 409) };
    }
    const id = ctx.registry.nextId(ctx.state, "dub");
    const shortLink = `${ctx.baseUrl}/go/${encodeURIComponent(slug)}`;
    const link: DubLinkRecord = {
      id,
      domain,
      key: slug,
      shortLink,
      destinationUrl,
      externalId: strField(body, "externalId") || undefined,
      tags: parseDubTags(body) ?? [],
      clicks: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    ctx.state.dubLinks.set(id, link);
    ctx.state.dubBySlug.set(slug, id);
    if (ctx.state.livingWorld.isEnabled()) {
      const qrBatchCode =
        strField(body, "qrBatchCode") ||
        link.tags.find((t) => t.startsWith("qr:"))?.slice(3) ||
        "";
      if (qrBatchCode) {
        const rawCity = strField(body, "city", "nyc").toLowerCase();
        const city =
          rawCity === "sf" || rawCity === "la" || rawCity === "chicago" || rawCity === "miami"
            ? rawCity
            : "nyc";
        ctx.state.livingWorld.onBdQrKitLive({
          venueIdOrOwner: strField(body, "venueId") || strField(body, "owner") || qrBatchCode,
          qrBatchCode,
          dubSlug: slug,
          city,
          campaignSlug: strField(body, "campaignSlug") || undefined,
          nowMs,
        });
      }
    }
    return {
      service: "dub",
      response: jsonResponse(serializeDubLink(link), 200),
      requestSummary: { slug, destinationUrl },
      responseSummary: { id, shortLink },
    };
  }

  if (path === "/ops/dub/links/upsert" && req.method === "PUT") {
    const body = await parseJsonBody(req);
    const destinationUrl = strField(body, "url");
    if (!destinationUrl) {
      return { service: "dub", response: jsonResponse({ error: "url is required" }, 400) };
    }
    const existing = [...ctx.state.dubLinks.values()].find(
      (link) => link.destinationUrl === destinationUrl,
    );
    const nextKey = strField(body, "key");
    const owner = nextKey ? ctx.state.dubBySlug.get(nextKey) : undefined;
    if (owner && owner !== existing?.id) {
      return {
        service: "dub",
        response: jsonResponse({ error: `link key '${nextKey}' is already in use` }, 409),
      };
    }
    if (existing) {
      const nextDomain = strField(body, "domain");
      if (nextDomain) existing.domain = nextDomain;
      if (nextKey && nextKey !== existing.key) {
        ctx.state.dubBySlug.delete(existing.key);
        existing.key = nextKey;
        existing.shortLink = `${ctx.baseUrl}/go/${encodeURIComponent(nextKey)}`;
        ctx.state.dubBySlug.set(nextKey, existing.id);
      }
      const nextExternalId = strField(body, "externalId");
      if (nextExternalId) existing.externalId = nextExternalId;
      const nextTags = parseDubTags(body);
      if (nextTags !== undefined) existing.tags = nextTags;
      existing.updatedAtMs = nowMs;
      return {
        service: "dub",
        response: jsonResponse(serializeDubLink(existing), 200),
        requestSummary: { slug: existing.key, destinationUrl },
        responseSummary: { id: existing.id, shortLink: existing.shortLink },
      };
    }
    const domain = strField(body, "domain", "go.ntwrk.party");
    const slug = nextKey || ctx.registry.nextId(ctx.state, "slug");
    const id = ctx.registry.nextId(ctx.state, "dub");
    const shortLink = `${ctx.baseUrl}/go/${encodeURIComponent(slug)}`;
    const link: DubLinkRecord = {
      id,
      domain,
      key: slug,
      shortLink,
      destinationUrl,
      externalId: strField(body, "externalId") || undefined,
      tags: parseDubTags(body) ?? [],
      clicks: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    ctx.state.dubLinks.set(id, link);
    ctx.state.dubBySlug.set(slug, id);
    if (ctx.state.livingWorld.isEnabled()) {
      const qrBatchCode =
        strField(body, "qrBatchCode") ||
        link.tags.find((t) => t.startsWith("qr:"))?.slice(3) ||
        "";
      if (qrBatchCode) {
        const rawCity = strField(body, "city", "nyc").toLowerCase();
        const city =
          rawCity === "sf" || rawCity === "la" || rawCity === "chicago" || rawCity === "miami"
            ? rawCity
            : "nyc";
        ctx.state.livingWorld.onBdQrKitLive({
          venueIdOrOwner: strField(body, "venueId") || strField(body, "owner") || qrBatchCode,
          qrBatchCode,
          dubSlug: slug,
          city,
          campaignSlug: strField(body, "campaignSlug") || undefined,
          nowMs,
        });
      }
    }
    return {
      service: "dub",
      response: jsonResponse(serializeDubLink(link), 200),
      requestSummary: { slug, destinationUrl },
      responseSummary: { id, shortLink },
    };
  }

  const dubLinkMatch = /^\/ops\/dub\/links\/([^/]+)$/.exec(path);
  if (dubLinkMatch && req.method === "GET") {
    const rawId = decodeURIComponent(dubLinkMatch[1]!);
    const link = resolveDubLink(ctx, rawId);
    if (!link) {
      return { service: "dub", response: jsonResponse({ error: "link not found" }, 404) };
    }
    return {
      service: "dub",
      response: jsonResponse(serializeDubLink(link), 200),
      responseSummary: { id: link.id, clicks: link.clicks },
    };
  }

  if (dubLinkMatch && req.method === "PATCH") {
    const rawId = decodeURIComponent(dubLinkMatch[1]!);
    const link = resolveDubLink(ctx, rawId);
    if (!link) {
      return { service: "dub", response: jsonResponse({ error: "link not found" }, 404) };
    }
    const body = await parseJsonBody(req);
    const nextKey = strField(body, "key");
    if (nextKey && nextKey !== link.key && ctx.state.dubBySlug.has(nextKey)) {
      return { service: "dub", response: jsonResponse({ error: `link key '${nextKey}' is already in use` }, 409) };
    }
    const nextUrl = strField(body, "url");
    if (nextUrl) link.destinationUrl = nextUrl;
    const nextDomain = strField(body, "domain");
    if (nextDomain) link.domain = nextDomain;
    if (nextKey && nextKey !== link.key) {
      ctx.state.dubBySlug.delete(link.key);
      link.key = nextKey;
      link.shortLink = `${ctx.baseUrl}/go/${encodeURIComponent(nextKey)}`;
      ctx.state.dubBySlug.set(nextKey, link.id);
    }
    const nextExternalId = strField(body, "externalId");
    if (nextExternalId) link.externalId = nextExternalId;
    const nextTags = parseDubTags(body);
    if (nextTags !== undefined) link.tags = nextTags;
    link.updatedAtMs = nowMs;
    return {
      service: "dub",
      response: jsonResponse(serializeDubLink(link), 200),
      responseSummary: { id: link.id, destinationUrl: link.destinationUrl },
    };
  }

  if (dubLinkMatch && req.method === "DELETE") {
    const rawId = decodeURIComponent(dubLinkMatch[1]!);
    const link = resolveDubLink(ctx, rawId);
    if (!link) {
      return { service: "dub", response: jsonResponse({ error: "link not found" }, 404) };
    }
    ctx.state.dubLinks.delete(link.id);
    if (ctx.state.dubBySlug.get(link.key) === link.id) {
      ctx.state.dubBySlug.delete(link.key);
    }
    return {
      service: "dub",
      response: jsonResponse({ id: link.id, key: link.key, deleted: true }, 200),
      responseSummary: { id: link.id, deleted: true },
    };
  }

  if (path === "/ops/dub/analytics" && req.method === "GET") {
    const filterLinkId = url.searchParams.get("linkId")?.trim();
    const filterKey = url.searchParams.get("key")?.trim();
    const links = [...ctx.state.dubLinks.values()].filter(
      (l) => (!filterLinkId || l.id === filterLinkId) && (!filterKey || l.key === filterKey),
    );
    const keys = new Set(links.map((l) => l.key));
    const totalClicks = links.reduce((sum, l) => sum + l.clicks, 0);
    const recentClicks = ctx.state.beaconEvents
      .filter((e) => e.utmSource === "dub_qr" && (!filterLinkId && !filterKey ? true : keys.has(e.qrBatchCode)))
      .slice(-100);
    return {
      service: "dub",
      response: jsonResponse(
        {
          totalLinks: links.length,
          totalClicks,
          clicks: totalClicks,
          links: links.map((l) => ({ id: l.id, key: l.key, shortLink: l.shortLink, clicks: l.clicks, url: l.destinationUrl })),
          recentClicks,
        },
        200,
      ),
      responseSummary: { totalLinks: links.length, totalClicks },
    };
  }

  const goMatch = /^\/go\/([^/]+)$/.exec(path);
  if (goMatch && req.method === "GET") {
    const slug = decodeURIComponent(goMatch[1]!);
    const id = ctx.state.dubBySlug.get(slug);
    const link = id ? ctx.state.dubLinks.get(id) : undefined;
    if (!link) {
      return { service: "dub", response: jsonResponse({ error: "shortlink not found" }, 404) };
    }
    link.clicks += 1;
    let brand = "ntwrk";
    let utmCampaign = "";
    let armId = "";
    let city = "nyc";
    try {
      const dest = new URL(link.destinationUrl);
      if (dest.hostname.includes("slop")) brand = "slop";
      else if (dest.hostname.includes("peon")) brand = "peon";
      else if (dest.hostname.includes("friends")) brand = "friends";
      utmCampaign = dest.searchParams.get("utm_campaign") ?? "";
      armId = dest.searchParams.get("arm_id") ?? "";
      city = dest.searchParams.get("city") ?? "nyc";
    } catch {
    }
    const ev = sanitizeBeaconEvent(ctx, {
      brand,
      city,
      event: "qr_scan",
      path: `/go/${slug}`,
      referrer: req.headers.get("referer") ?? "shortlink",
      utmSource: "dub_qr",
      utmCampaign,
      armId,
      qrBatchCode: slug,
    });
    ctx.state.beaconEvents.push(ev);

    const clickWebhookPayload = {
      id: ctx.registry.nextId(ctx.state, "dub_evt"),
      event: "link.clicked",
      createdAt: new Date(nowMs).toISOString(),
      data: {
        link: {
          id: link.id,
          domain: link.domain,
          key: link.key,
          shortLink: link.shortLink,
          url: link.destinationUrl,
          externalId: link.externalId ?? null,
          tags: link.tags,
        },
        click: {
          id: ev.id,
          timestamp: new Date(nowMs).toISOString(),
          country: "US",
          city,
          referer: req.headers.get("referer") ?? "(direct)",
        },
      },
    };
    const deliveries = await ctx.webhooks.dispatch(ctx.state, "dub", "link.clicked", clickWebhookPayload);

    return {
      service: "dub",
      response: new Response(null, {
        status: 302,
        headers: {
          location: link.destinationUrl,
          "cache-control": "no-store",
        },
      }),
      requestSummary: { slug },
      responseSummary: { location: link.destinationUrl, clicks: link.clicks, beaconId: ev.id },
      ...(deliveries.length ? { webhookTriggered: deliveries.map((d) => d.deliveryId) } : {}),
    };
  }

  return null;
}
