/**
 * Optional Zero-Dependency Hybrid Semantic Embedding Recall (BM25 + Cosine Vector RRF)
 * with Disk-Backed LRU Vector Cache & Zero-Blocking / Low-Latency Async Auto-Recall Channel.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { EmbeddingConfig } from "../types.js";

const MAX_CACHE_ENTRIES = 4096;
const EMBEDDING_BATCH_SIZE = 32;
const vectorCache = new Map<string, Float32Array>();
let diskCacheLoaded = false;

function getDefaultCachePath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "rp-library", "vector-cache.json");
}

function cacheKey(endpoint: string, model: string, text: string): string {
  const hash = createHash("sha1").update(text, "utf8").digest("hex").slice(0, 16);
  return `${endpoint}|${model}|${hash}`;
}

export function loadVectorCacheFromDisk(filePath = getDefaultCachePath()): void {
  if (diskCacheLoaded) return;
  diskCacheLoaded = true;
  try {
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, number[]>;
    if (!raw || typeof raw !== "object") return;
    for (const [k, arr] of Object.entries(raw)) {
      if (Array.isArray(arr) && arr.length > 0) {
        vectorCache.set(k, Float32Array.from(arr));
      }
    }
  } catch {
    // Non-fatal
  }
}

export function saveVectorCacheToDisk(filePath = getDefaultCachePath()): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const obj: Record<string, number[]> = {};
    let count = 0;
    for (const [k, vec] of vectorCache.entries()) {
      obj[k] = Array.from(vec);
      if (++count >= MAX_CACHE_ENTRIES) break;
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(obj), "utf8");
      fs.renameSync(tmpPath, filePath);
    } catch (e) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw e;
    }
  } catch {
    // Non-fatal
  }
}

function lruGet(key: string): Float32Array | undefined {
  loadVectorCacheFromDisk();
  const hit = vectorCache.get(key);
  if (!hit) return undefined;
  vectorCache.delete(key);
  vectorCache.set(key, hit);
  return hit;
}

function lruSet(key: string, vec: Float32Array): void {
  if (vectorCache.has(key)) {
    vectorCache.delete(key);
  }
  vectorCache.set(key, vec);
  if (vectorCache.size > MAX_CACHE_ENTRIES) {
    const oldest = vectorCache.keys().next().value;
    if (oldest) vectorCache.delete(oldest);
  }
}

export function cosineSimilarity(a: Float32Array | number[], b: Float32Array | number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * True N-way weighted Reciprocal Rank Fusion (RRF, k=60):
 * fuses any number of ranked ID lists without fragile score calibration.
 */
export function reciprocalRankFusionN<T extends string | number>(
  rankedLists: Array<{ ids: T[]; weight?: number }>,
  k = 60,
): Array<{ id: T; score: number }> {
  const scores = new Map<T, number>();
  for (const list of rankedLists) {
    if (!list || list.ids.length === 0) continue;
    const weight = list.weight ?? 1;
    if (weight <= 0) continue;
    for (let idx = 0; idx < list.ids.length; idx++) {
      const id = list.ids[idx]!;
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + idx + 1));
    }
  }
  return Array.from(scores.entries())
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Reciprocal Rank Fusion (RRF, k=60): 2-way backwards-compatible wrapper around `reciprocalRankFusionN`.
 */
export function reciprocalRankFusion<T extends string | number>(
  bm25Ranked: T[],
  semanticRanked: T[],
  k = 60,
): Array<{ id: T; score: number }> {
  return reciprocalRankFusionN([{ ids: bm25Ranked }, { ids: semanticRanked }], k);
}

/**
 * Synchronous zero-blocking semantic ranking using already-cached vectors
 * (allows automatic per-turn recall to fuse semantic RRF with 0 network wait when cache is warm).
 */
export function getCachedSemanticRanking(
  config: EmbeddingConfig | undefined,
  query: string,
  documents: string[],
  minSimilarity = 0.30,
): Array<{ index: number; similarity: number }> | null {
  if (!config?.enabled || !config.endpoint.trim() || !config.model.trim() || !query.trim() || documents.length === 0) {
    return null;
  }
  const endpoint = config.endpoint.trim();
  const model = config.model.trim();
  const qVec = lruGet(cacheKey(endpoint, model, query.trim().slice(0, 1800)));
  if (!qVec) return null;

  const scored: Array<{ index: number; similarity: number }> = [];
  for (let i = 0; i < documents.length; i++) {
    const trimmed = (documents[i] ?? "").trim().slice(0, 1800);
    if (!trimmed) continue;
    const dVec = lruGet(cacheKey(endpoint, model, trimmed));
    if (!dVec) continue;
    const sim = cosineSimilarity(qVec, dVec);
    if (sim >= minSimilarity) {
      scored.push({ index: i, similarity: sim });
    }
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored;
}

/**
 * Async single-query semantic ranking with tight timeout ceiling (default 280ms):
 * reuses already-prewarmed cached document vectors and embeds ONLY the single `query` string
 * asynchronously so Pi's `async context` hook gets live semantic RRF with graceful `null` fallback.
 */
export async function rankWithAsyncQueryEmbedding(
  config: EmbeddingConfig | undefined,
  query: string,
  documents: string[],
  options: { minSimilarity?: number; timeoutMs?: number } = {},
): Promise<Array<{ index: number; similarity: number }> | null> {
  if (!config?.enabled || !config.endpoint.trim() || !config.model.trim() || !query.trim() || documents.length === 0) {
    return null;
  }

  const endpoint = config.endpoint.trim();
  const model = config.model.trim();
  const minSimilarity = options.minSimilarity ?? 0.30;
  const timeoutMs = options.timeoutMs ?? 800;

  // Collect cached document vectors first — if none are warm, bail out with 0ms network cost
  const cachedDocs: Array<{ index: number; vec: Float32Array }> = [];
  for (let i = 0; i < documents.length; i++) {
    const trimmed = (documents[i] ?? "").trim().slice(0, 1800);
    if (!trimmed) continue;
    const dVec = lruGet(cacheKey(endpoint, model, trimmed));
    if (dVec) {
      cachedDocs.push({ index: i, vec: dVec });
    }
  }
  if (cachedDocs.length === 0) return null;

  const trimmedQuery = query.trim().slice(0, 1800);
  let qVec = lruGet(cacheKey(endpoint, model, trimmedQuery));
  if (!qVec) {
    const embedded = await embedTexts(config, [trimmedQuery], timeoutMs);
    qVec = embedded?.[0] ?? undefined;
  }
  if (!qVec) return null;

  const scored: Array<{ index: number; similarity: number }> = [];
  for (const doc of cachedDocs) {
    const sim = cosineSimilarity(qVec, doc.vec);
    if (sim >= minSimilarity) {
      scored.push({ index: doc.index, similarity: sim });
    }
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored;
}

/**
 * Batch-embed texts via an OpenAI-compatible `/embeddings` endpoint with persistent LRU content caching.
 */
export async function embedTexts(
  config: EmbeddingConfig | undefined,
  texts: string[],
  timeoutMs = 5000,
): Promise<Array<Float32Array | null> | null> {
  if (!config?.enabled || !config.endpoint.trim() || !config.model.trim() || texts.length === 0) {
    return null;
  }

  const endpoint = config.endpoint.trim();
  const model = config.model.trim();
  const results: Array<Float32Array | null> = new Array(texts.length).fill(null);
  const missingIndices: number[] = [];
  const missingTexts: string[] = [];

  for (let i = 0; i < texts.length; i++) {
    const trimmed = (texts[i] ?? "").trim().slice(0, 1800);
    if (!trimmed) continue;
    const key = cacheKey(endpoint, model, trimmed);
    const cached = lruGet(key);
    if (cached) {
      results[i] = cached;
    } else {
      missingIndices.push(i);
      missingTexts.push(trimmed);
    }
  }

  if (missingTexts.length === 0) return results;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let wroteNew = false;
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.apiKey?.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }

    for (let offset = 0; offset < missingTexts.length; offset += EMBEDDING_BATCH_SIZE) {
      const batchTexts = missingTexts.slice(offset, offset + EMBEDDING_BATCH_SIZE);
      const batchIndices = missingIndices.slice(offset, offset + EMBEDDING_BATCH_SIZE);
      const resp = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, input: batchTexts }),
        signal: controller.signal,
      });
      if (!resp.ok) return null;
      const json = (await resp.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>;
      };
      if (!Array.isArray(json?.data)) return null;

      const rows = json.data;
      for (let j = 0; j < rows.length; j++) {
        const row = rows[j];
        if (!row || !Array.isArray(row.embedding) || row.embedding.length === 0) continue;
        const pos = typeof row.index === "number" ? row.index : j;
        const origIdx = batchIndices[pos];
        const text = batchTexts[pos];
        if (origIdx === undefined || !text) continue;
        const vec = Float32Array.from(row.embedding);
        results[origIdx] = vec;
        lruSet(cacheKey(endpoint, model, text), vec);
        wroteNew = true;
      }
    }
    if (wroteNew) saveVectorCacheToDisk();
    return results;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Rank candidate documents by cosine similarity against `query` (returns indices sorted desc). */
export async function rankBySemanticSimilarity(
  config: EmbeddingConfig | undefined,
  query: string,
  documents: string[],
  minSimilarity = 0.25,
): Promise<Array<{ index: number; similarity: number }> | null> {
  if (!config?.enabled || !query.trim() || documents.length === 0) return null;
  const vectors = await embedTexts(config, [query, ...documents]);
  if (!vectors || !vectors[0]) return null;
  const qVec = vectors[0];
  const scored: Array<{ index: number; similarity: number }> = [];
  for (let i = 0; i < documents.length; i++) {
    const dVec = vectors[i + 1];
    if (!dVec) continue;
    const sim = cosineSimilarity(qVec, dVec);
    if (sim >= minSimilarity) {
      scored.push({ index: i, similarity: sim });
    }
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored;
}

/** Fire-and-forget background pre-warming so automatic per-turn RRF has warm vectors with 0 TTFT penalty. */
export function prewarmEmbeddingCache(
  config: EmbeddingConfig | undefined,
  texts: string[],
  maxTexts = 512,
): void {
  if (!config?.enabled || texts.length === 0) return;
  const cap = Math.max(1, Math.min(maxTexts, 512));
  void embedTexts(config, texts.slice(0, cap), 12000).catch(() => {});
}
