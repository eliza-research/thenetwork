/**
 * Deterministic Offline Map Tile Twin (OpenStreetMap PNG tile server).
 *
 * Serves valid CRC32 + zlib-deflated 256x256 PNG tiles for Observatory Leaflet maps
 * in Simulation Mode so browser sessions make zero external requests to `tile.openstreetmap.org`.
 */
import { createPngFixture } from "../../../../tools/vibestack/vibestack/emulate/fixtures.ts";
import { md5Hex, type ServiceContext, type ServiceResult } from "../http-helpers.ts";

const MIN_ZOOM = 0;
const MAX_ZOOM = 19;

let cachedTilePng: Uint8Array | null = null;
let cachedTileEtag: string | null = null;

function tilePngAsset(): { png: Uint8Array; etag: string } {
  if (!cachedTilePng || !cachedTileEtag) {
    cachedTilePng = createPngFixture({ width: 256, height: 256, rgba: [20, 24, 34, 255] });
    cachedTileEtag = `"${md5Hex(cachedTilePng)}"`;
  }
  return { png: cachedTilePng, etag: cachedTileEtag };
}

// RFC 9110 weak comparison for If-None-Match: a weak tag matches its
// strong form, a comma-separated list matches on any member, and a
// bare "*" matches any current representation. Malformed tags (for
// example an unquoted or unclosed value) never match.
function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const value = header.trim();
  if (value === "*") return true;
  const target = etag.startsWith("W/") ? etag.slice(2).trim() : etag;
  return value.split(",").some((part) => {
    const tag = part.trim();
    const normalized = tag.startsWith("W/") ? tag.slice(2).trim() : tag;
    return normalized === target;
  });
}

const TILE_PATH_RE = /^\/(?:_mock\/)?tiles\/(-?\d+)\/(-?\d+)\/(-?\d+)\.png$/;

export function handleTilesRequest(
  _ctx: ServiceContext,
  req: Request,
  url: URL,
): ServiceResult | null {
  const m = TILE_PATH_RE.exec(url.pathname);
  if (!m) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return {
      service: "tiles",
      response: new Response("Method Not Allowed", { status: 405 }),
    };
  }
  const z = Number.parseInt(m[1]!, 10);
  const x = Number.parseInt(m[2]!, 10);
  const y = Number.parseInt(m[3]!, 10);
  const maxCoord = z >= MIN_ZOOM && z <= MAX_ZOOM ? 2 ** z : 0;
  if (
    !Number.isInteger(z) ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    z < MIN_ZOOM ||
    z > MAX_ZOOM ||
    x < 0 ||
    y < 0 ||
    x >= maxCoord ||
    y >= maxCoord
  ) {
    return {
      service: "tiles",
      response: new Response("Tile out of bounds", {
        status: 404,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      }),
      requestSummary: { z, x, y, outOfBounds: true },
      responseSummary: { status: 404 },
    };
  }

  const { png, etag } = tilePngAsset();
  const baseHeaders: Record<string, string> = {
    "content-type": "image/png",
    "content-length": String(png.byteLength),
    "cache-control": "public, max-age=3600",
    "access-control-allow-origin": "*",
    "accept-ranges": "bytes",
    etag,
  };
  if (ifNoneMatchMatches(req.headers.get("if-none-match"), etag)) {
    return {
      service: "tiles",
      response: new Response(null, { status: 304, headers: baseHeaders }),
      requestSummary: { z, x, y },
      responseSummary: { status: 304 },
    };
  }
  return {
    service: "tiles",
    response: new Response(req.method === "HEAD" ? null : new Uint8Array(png), {
      status: 200,
      headers: baseHeaders,
    }),
    requestSummary: { z, x, y },
    responseSummary: { bytes: png.byteLength, etag },
  };
}
