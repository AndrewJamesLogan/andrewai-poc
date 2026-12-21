// One-off loader for the AndrewAI knowledge base. Deploy, run, then delete.
// - "load":  takes the chunk bundle in the request body (or reads knowledge-chunks.json
//            from the private Storage bucket kb-import) and upserts public.kb_sources + public.kb_chunks.
// - "embed": fills in gte-small embeddings for the next batch of chunks that have none.
// - "search": spot-checks search results for a question.
// Protected by a one-time token set at deploy time (never committed).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const INGEST_TOKEN = "REPLACE_AT_DEPLOY";
const BUCKET = "kb-import";
const OBJECT = "knowledge-chunks.json";

function serverKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  return keys["default"] ?? Object.values(keys)[0];
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, serverKey(), { auth: { persistSession: false } });
const model = new Supabase.ai.Session("gte-small");
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-ingest-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...CORS } });

type Source = { key: string; title: string; filename: string; kind: string; words: number; chunks: number };
type Chunk = { source: string; i: number; loc: string | null; content: string };

async function load(inline?: { sources: Source[]; chunks: Chunk[] }) {
  let bundle = inline;
  if (!bundle) {
    const { data: file, error } = await db.storage.from(BUCKET).download(OBJECT);
    if (error) throw new Error(`download failed: ${error.message}`);
    bundle = JSON.parse(await file.text()) as { sources: Source[]; chunks: Chunk[] };
  }

  const { data: srcRows, error: e1 } = await db.from("kb_sources").upsert(
    bundle.sources.map((s) => ({
      source_key: s.key, title: s.title, filename: s.filename, kind: s.kind, word_count: s.words, chunk_count: s.chunks,
    })),
    { onConflict: "source_key" },
  ).select("id, source_key");
  if (e1) throw new Error(`sources upsert failed: ${e1.message}`);
  const idOf = new Map(srcRows!.map((r) => [r.source_key, r.id]));

  // Replace chunks wholesale so a re-run never leaves stale passages behind.
  const { error: e2 } = await db.from("kb_chunks").delete().in("source_id", [...idOf.values()]);
  if (e2) throw new Error(`chunk clear failed: ${e2.message}`);
  for (let i = 0; i < bundle.chunks.length; i += 200) {
    const rows = bundle.chunks.slice(i, i + 200).map((c) => ({
      source_id: idOf.get(c.source), chunk_index: c.i, location: c.loc, content: c.content,
    }));
    const { error: e3 } = await db.from("kb_chunks").insert(rows);
    if (e3) throw new Error(`chunk insert failed at ${i}: ${e3.message}`);
  }
  return { sources: srcRows!.length, chunks: bundle.chunks.length };
}

async function embed(batch: number) {
  const { data: rows, error } = await db.from("kb_chunks")
    .select("id, content, kb_sources(title)").is("embedding", null).order("id").limit(batch);
  if (error) throw new Error(`select failed: ${error.message}`);
  for (const r of rows ?? []) {
    const title = (r as any).kb_sources?.title ?? "";
    const vec = await model.run(`${title}: ${r.content}`, { mean_pool: true, normalize: true });
    const { error: e } = await db.from("kb_chunks").update({ embedding: JSON.stringify(vec) }).eq("id", r.id);
    if (e) throw new Error(`update ${r.id} failed: ${e.message}`);
  }
  const { count } = await db.from("kb_chunks").select("id", { count: "exact", head: true }).is("embedding", null);
  return { embedded: rows?.length ?? 0, remaining: count };
}

// Spot-check search quality after an import (same call the mcp function makes).
async function search(q: string) {
  const vec = await model.run(q, { mean_pool: true, normalize: true });
  const { data, error } = await db.rpc("search_knowledge", { query_text: q, query_embedding: JSON.stringify(vec), match_count: 6 });
  if (error) throw new Error(`search failed: ${error.message}`);
  return (data ?? []).map((d: any) => ({ title: d.title, location: d.location, score: d.score, start: d.content.slice(0, 160) }));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (INGEST_TOKEN === "REPLACE_AT_DEPLOY" || req.headers.get("x-ingest-token") !== INGEST_TOKEN) {
    return json({ error: "forbidden" }, 403);
  }
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action === "load") return json(await load(body.bundle));
    if (body.action === "search") return json(await search(String(body.q ?? "")));
    if (body.action === "embed") return json(await embed(Math.min(Math.max(Number(body.batch) || 10, 1), 50)));
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
