import { openAsBlob, statSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { nodeReadable } from "./streams.ts";
import { fileURLToPath } from "node:url";

type Path = string | URL;
const mime = new Map([
  [".css", "text/css"], [".html", "text/html"], [".js", "text/javascript"],
  [".json", "application/json"], [".md", "text/markdown"], [".png", "image/png"],
  [".svg", "image/svg+xml"], [".txt", "text/plain"], [".woff2", "font/woff2"],
]);

function resolveLocalPath(path: Path): string {
  if (path instanceof URL) {
    if (path.protocol !== "file:") throw new TypeError("File URL must use file: protocol");
    const local = fileURLToPath(path);
    if (!local || local.includes("\0")) throw new TypeError("Invalid file path");
    return local;
  }
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
    throw new TypeError("File path must be a non-empty string without null bytes");
  }
  return path;
}

export function fileAt(path: Path) {
  const local = resolveLocalPath(path);
  const type = mime.get(extname(local).toLowerCase()) ?? "application/octet-stream";
  return Object.freeze({
    get size() {
      try { return statSync(local).size; } catch { return 0; }
    },
    type,
    text: () => readFile(local, "utf8"),
    bytes: () => readFile(local),
    async arrayBuffer() {
      const bytes = await readFile(local);
      return Uint8Array.from(bytes).buffer;
    },
    async json() { return JSON.parse(await readFile(local, "utf8")); },
    async exists() { return access(local).then(() => true, () => false); },
    blob: () => openAsBlob(local, { type }),
  });
}

type Data = string | ArrayBuffer | ArrayBufferView | Blob | Response | ReturnType<typeof fileAt> | ReadableStream<Uint8Array>;

function isFileHandle(value: object): value is ReturnType<typeof fileAt> {
  return "blob" in value && typeof (value as { blob?: unknown }).blob === "function";
}

function isReadableByteStream(value: object): value is ReadableStream<Uint8Array> {
  return "getReader" in value && typeof (value as { getReader?: unknown }).getReader === "function";
}

export async function writePath(path: Path, value: Data): Promise<void> {
  const local = resolveLocalPath(path);
  if (value === null || value === undefined) {
    throw new TypeError("writePath value must not be null or undefined");
  }
  if (typeof value === "string") {
    await mkdir(dirname(local), { recursive: true });
    return writeFile(local, value);
  }
  if (value instanceof ArrayBuffer) {
    await mkdir(dirname(local), { recursive: true });
    return writeFile(local, new Uint8Array(value));
  }
  if (ArrayBuffer.isView(value)) {
    await mkdir(dirname(local), { recursive: true });
    return writeFile(local, new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (typeof value !== "object") {
    throw new TypeError("Unsupported writePath payload");
  }
  let stream: ReadableStream<Uint8Array> | null;
  if (value instanceof Response) {
    stream = value.body;
  } else if (value instanceof Blob) {
    stream = value.stream();
  } else if (isFileHandle(value)) {
    stream = (await value.blob()).stream();
  } else if (isReadableByteStream(value)) {
    stream = value;
  } else {
    throw new TypeError("Unsupported writePath payload");
  }
  await mkdir(dirname(local), { recursive: true });
  if (stream) await pipeline(nodeReadable(stream), createWriteStream(local));
  else await writeFile(local, "");
}
