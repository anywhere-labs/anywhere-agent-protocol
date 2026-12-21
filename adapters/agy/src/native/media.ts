import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Payload } from "./connect.js";

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_BYTES = 256 << 20;

interface CachedMedia {
  uri: string;
  file: string;
  bytes: number;
}

// AAP transports host paths only. Never trust a filename supplied by a model.
export class MediaCache {
  private directory?: string;
  private entries = new Map<string, CachedMedia>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {}

  store(entry: Payload) {
    const data = entry.base64Data ?? entry.inlineData;
    if (typeof data !== "string" || !data || data.length > (64 << 20)) return;
    const digest = createHash("sha256").update(data).digest("hex");
    const existing = this.entries.get(digest);
    if (existing) {
      // Refresh LRU recency.
      this.entries.delete(digest);
      this.entries.set(digest, existing);
      return existing.uri;
    }
    const extension = /^\w+\/(png|jpe?g|webp|gif|mp4|wav|pdf)$/i.exec(entry.mimeType)?.[1] ?? "bin";
    this.directory ??= mkdtempSync(join(tmpdir(), "aap-agy-"));
    const file = join(this.directory, digest + "." + extension);
    const buf = Buffer.from(data, "base64");
    writeFileSync(file, buf, { mode: 0o600, flag: "wx" });
    const uri = pathToFileURL(file).href;
    this.entries.set(digest, { uri, file, bytes: buf.length });
    this.totalBytes += buf.length;
    this.evict(digest);
    return uri;
  }

  private evict(keepDigest: string) {
    for (const [digest, item] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxBytes) break;
      if (digest === keepDigest) continue;
      this.entries.delete(digest);
      this.totalBytes = Math.max(0, this.totalBytes - item.bytes);
      try { rmSync(item.file, { force: true }); } catch {}
    }
  }

  close() {
    this.entries.clear();
    this.totalBytes = 0;
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
