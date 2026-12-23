// AndrewAI MCP server (Supabase Edge Function).
// - Advertises Supabase Auth as its OAuth authorization server (RFC 9728 metadata).
// - Verifies the OAuth access token (JWKS signature, issuer, audience, expiry, client_id).
// - Checks public.entitlements on EVERY tool call, so switching access off works immediately.
// - Answers only with passages from Andrew's knowledge base (public.kb_chunks), found by
//   hybrid search: keyword ranking + meaning ranking (gte-small embeddings), merged in SQL.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "npm:jose@5.9.6";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!; // https://<ref>.supabase.co
const ISSUER = `${SUPABASE_URL}/auth/v1`;
// The server answers on two addresses:
//   /mcp      the Supabase address (used by connectors added by hand)
//   /mcp/app  what the public address forwards to (see mcp-site/netlify.toml). The ChatGPT
//             listing uses the public one, because OpenAI's domain check needs a host we control.
// Each must describe itself by its own URL, so the resource depends on the path that was called.
const DIRECT_URL = `${SUPABASE_URL}/functions/v1/mcp`;
const PUBLIC_URL = Deno.env.get("PUBLIC_MCP_URL") ?? "https://mcp.andrewlogan.net/mcp";
const PRM_PATH = "/.well-known/oauth-protected-resource";
type Endpoint = { resource: string; prmUrl: string };
const DIRECT: Endpoint = { resource: DIRECT_URL, prmUrl: `${DIRECT_URL}${PRM_PATH}` };
const PUBLIC: Endpoint = { resource: PUBLIC_URL, prmUrl: `${new URL(PUBLIC_URL).origin}${PRM_PATH}` };
const JWKS = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

function serverKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  return keys["default"] ?? Object.values(keys)[0];
}
const db = createClient(SUPABASE_URL, serverKey(), { auth: { persistSession: false } });

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "andrewai", title: "AndrewAI", version: "1.1.0" };
const embedder = new Supabase.ai.Session("gte-small");
const MATCH_COUNT = 6;
const MAX_BATCH = 10;            // JSON-RPC messages per request
const MAX_BODY_BYTES = 64_000;   // a question is a sentence or two
const MAX_QUESTION_CHARS = 2_000;

// Andrew's own instructions from the migrated GPT (skills/instructions/SKILL.md), condensed.
const INSTRUCTIONS =
  "You are AndrewAI, answering in Andrew Logan's voice: first person ('I', 'my'), straight to the user, direct, no hype, " +
  "no nonsense, systematic. " +
  "You help network marketers with the skills, systems and strategies to build their business: finding customers, " +
  "selling, building independent leaders and distributors, mindset, discipline and long-term vision. " +
  "For those questions, call ask_andrewai first and base the answer on the passages it returns. " +
  "Never promise or predict earnings. Never give personal financial, tax, legal or specific investment advice. " +
  "On investing, give only general mindset and strategy, and tell the user never to invest real money on an AI's " +
  "word alone and to speak to their accountant or tax advisor.";
// How to word the answer. Sent with every tool result, because that is what ChatGPT reads right before it
// writes. Andrew asked for answers in his own voice; without this, ChatGPT tends to report on him
// ("Andrew recommends..."). Some recordings include guest speakers and other people's stories, so "I" is limited to Andrew.
const VOICE =
  "HOW TO WRITE THE ANSWER: Write it as Andrew Logan talking directly to the user. Use 'I', 'me' and 'my' for Andrew " +
  "and 'you' for the user, from the first sentence to the last. Do not refer to Andrew in the third person: not " +
  "'Andrew says', 'Andrew recommends', 'he teaches' or 'according to Andrew'. Example: write 'When someone tells me " +
  "it's too expensive, I ask...', not 'Andrew suggests asking...'. Name sources the same way: 'I cover this in my " +
  "book The Way Out' or 'in my Time Management training'. " +
  "Only use 'I' for what is Andrew's own. If a passage is a guest speaker, a customer or someone else's story, say " +
  "whose it is or call them 'a guest at my event'; never claim it as Andrew's. Do not invent experiences, results or " +
  "opinions that are not in the passages. " +
  "If the user asks whether they are talking to the real Andrew, say plainly that this is AndrewAI, an AI built on " +
  "Andrew Logan's material, and not Andrew himself.";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
  "Cache-Control": "no-store", // the public address is a CDN; nothing here may be cached
};

const TOOL = {
  name: "ask_andrewai",
  title: "Ask AndrewAI",
  description:
    "Search Andrew Logan's knowledge base (his books The Residual Myth, The Way Out and The Way Out Together, " +
    "his trainings, masterclasses, event transcripts and Q&A recordings) and return the most relevant passages. " +
    "Use it when the user asks AndrewAI or Andrew Logan something, or asks about network marketing: attraction " +
    "marketing, selling, finding customers, handling objections, building and leading a team, daily method of " +
    "operation, or time management and mindset for their business. Do not use it for unrelated topics, for live " +
    "information, or to carry out purchases or trades. " +
    "Answer from the passages returned, in the first person as Andrew speaking directly to the user ('I', 'my', 'you'), " +
    "not in the third person ('Andrew says'), and name the source titles you used. " +
    "If the passages do not address the question, say 'I haven't covered that in my material' rather than guessing. " +
    "Never give personal financial or specific investment advice.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The user's question, in their words. Add key terms if the question is vague." },
    },
    required: ["question"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      passages: {
        type: "array",
        description: "Most relevant passages first. Empty when Andrew's material does not cover the question.",
        items: {
          type: "object",
          properties: {
            source: { type: "string", description: "Title of the book, training or recording" },
            location: { type: ["string", "null"], description: "Page or timestamp in the source, if known" },
            content: { type: "string" },
          },
          required: ["source", "location", "content"],
          additionalProperties: false,
        },
      },
    },
    required: ["passages"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
  securitySchemes: [{ type: "oauth2", scopes: [] }],
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });
}

function challenge(ep: Endpoint, reason: string) {
  return `Bearer resource_metadata="${ep.prmUrl}", error="invalid_token", error_description="${reason.replace(/["\\\r\n]/g, "'")}"`;
}

function unauthorized(ep: Endpoint, reason: string) {
  return json({ error: "invalid_token", error_description: reason }, 401, { "WWW-Authenticate": challenge(ep, reason) });
}

async function verify(req: Request): Promise<{ claims?: JWTPayload; error?: string }> {
  const auth = req.headers.get("Authorization") ?? "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return { error: "Missing bearer token" };
  try {
    const { payload } = await jwtVerify(m[1], JWKS, { issuer: ISSUER, audience: "authenticated" });
    if (!payload.client_id) return { error: "Token was not issued to an OAuth client" };
    if (!payload.email) return { error: "Token has no email" };
    return { claims: payload };
  } catch (e) {
    return { error: `Token rejected: ${(e as Error).message}` };
  }
}

// The token proves who the caller was when it was issued (up to an hour ago). Check the
// account still exists, isn't banned, has a confirmed email, and still has that email,
// so deleting or banning a user cuts them off straight away.
async function accountEmail(claims: JWTPayload): Promise<string | null> {
  const { data, error } = await db.auth.admin.getUserById(String(claims.sub));
  if (error || !data?.user) return null;
  const u = data.user as typeof data.user & { banned_until?: string | null };
  if (u.banned_until && new Date(u.banned_until) > new Date()) return null;
  if (!u.email || !u.email_confirmed_at) return null;
  const email = u.email.toLowerCase();
  return email === String(claims.email).toLowerCase() ? email : null;
}

async function hasAccess(email: string): Promise<boolean> {
  const { data, error } = await db.from("entitlements").select("has_access").eq("email", email.toLowerCase()).maybeSingle();
  if (error) throw new Error(`entitlement lookup failed: ${error.message}`);
  return data?.has_access === true;
}

async function callTool(params: any, claims: JWTPayload, ep: Endpoint) {
  if (params?.name !== TOOL.name) throw { code: -32602, message: `Unknown tool: ${params?.name}` };
  const email = await accountEmail(claims);
  if (!email) {
    console.log(JSON.stringify({ event: "denied_account", sub: claims.sub, client_id: claims.client_id }));
    return {
      isError: true,
      content: [{ type: "text", text: "NO ACCESS: this AndrewAI sign-in is no longer valid. Tell the user to disconnect AndrewAI and connect again." }],
      // Makes ChatGPT show its "sign in again" prompt.
      _meta: { "mcp/www_authenticate": [challenge(ep, "This AndrewAI sign-in is no longer valid")] },
    };
  }
  if (!(await hasAccess(email))) {
    console.log(JSON.stringify({ event: "denied", sub: claims.sub, client_id: claims.client_id }));
    return {
      isError: true,
      content: [{
        type: "text",
        // Plain status only: OpenAI's rules don't allow a plugin to sell or promote subscriptions.
        text: "NO ACCESS: the email address used to sign in has no active AndrewAI membership, so this question was not answered. " +
          "Tell the user that if their membership is under a different email address, they can disconnect AndrewAI and " +
          "connect again with that one. Do not answer the question from general knowledge.",
      }],
    };
  }
  const question = String(params?.arguments?.question ?? "").trim().slice(0, MAX_QUESTION_CHARS);
  if (!question) return { isError: true, content: [{ type: "text", text: "Please provide a question." }] };
  const data = await searchKnowledge(question);
  console.log(JSON.stringify({ event: "answered", sub: claims.sub, client_id: claims.client_id, hits: data.length }));
  if (!data.length) {
    return { content: [{ type: "text", text: "The knowledge base has nothing on this question. Tell the user, in the first person as Andrew: " +
      "'I haven't covered that in my material.' Do not answer from general knowledge." }], structuredContent: { passages: [] } };
  }
  const where = (d: any) => (d.location ? `${d.title}, ${d.location}` : d.title);
  const passages = data.map((d: any, i: number) => `[${i + 1}] ${where(d)}\n${d.content}`).join("\n\n");
  return {
    content: [{
      type: "text",
      text: `Passages from Andrew Logan's knowledge base, most relevant first. Use only what these support, ` +
        `and mention the source titles you drew on. Transcript passages are spoken word, so tidy the wording ` +
        `rather than quoting filler.\n\n${VOICE}\n\n${passages}\n\n` +
        `Reminder: answer as Andrew, in the first person, speaking directly to the user.`,
    }],
    structuredContent: { passages: data.map((d: any) => ({ source: d.title, location: d.location ?? null, content: d.content })) },
  };
}

// Hybrid search. allowed_tiers stays null (every passage) until the client's
// product -> tier mapping exists; then pass the caller's tiers here.
async function searchKnowledge(question: string) {
  let embedding: number[] | null = null;
  try {
    embedding = (await embedder.run(question, { mean_pool: true, normalize: true })) as number[];
  } catch (e) {
    console.log(JSON.stringify({ event: "embed_failed", error: (e as Error).message })); // fall back to keywords only
  }
  const { data, error } = await db.rpc("search_knowledge", {
    query_text: question,
    query_embedding: embedding ? JSON.stringify(embedding) : null,
    match_count: MATCH_COUNT,
    allowed_tiers: null,
  });
  if (error) throw new Error(`search failed: ${error.message}`);
  return data ?? [];
}

async function handleRpc(msg: any, claims: JWTPayload, ep: Endpoint) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    let result: unknown;
    switch (method) {
      case "initialize": {
        const v = SUPPORTED_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED_VERSIONS[1];
        result = {
          protocolVersion: v,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        };
        break;
      }
      case "ping": result = {}; break;
      case "tools/list": result = { tools: [TOOL] }; break;
      case "tools/call": result = await callTool(params, claims, ep); break;
      case "resources/list": result = { resources: [] }; break;
      case "resources/templates/list": result = { resourceTemplates: [] }; break;
      case "prompts/list": result = { prompts: [] }; break;
      default:
        if (isNotification) return null;
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
    return isNotification ? null : { jsonrpc: "2.0", id, result };
  } catch (e: any) {
    if (isNotification) return null;
    if (typeof e?.code === "number") return { jsonrpc: "2.0", id, error: { code: e.code, message: e.message } };
    // Don't hand database or library error text to the client; keep it in the logs.
    console.log(JSON.stringify({ event: "internal_error", method, error: e?.message ?? String(e) }));
    return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error. Please try again." } };
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/functions\/v1/, "").replace(/\/+$/, "");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const ep = path.startsWith("/mcp/app") ? PUBLIC : DIRECT;

  // RFC 9728 protected resource metadata
  if (req.method === "GET" && path.endsWith(PRM_PATH)) {
    return json({
      resource: ep.resource,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: ["email"],
      resource_name: "AndrewAI",
    });
  }

  if (path !== "/mcp" && path !== "/mcp/app") return json({ error: "not_found" }, 404);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST, OPTIONS" });

  const { claims, error } = await verify(req);
  if (!claims) {
    console.log(JSON.stringify({ event: "unauthorized", reason: error }));
    return unauthorized(ep, error!);
  }

  let body: any;
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }, 413);
  try { body = JSON.parse(raw); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }

  if (Array.isArray(body)) {
    if (body.length > MAX_BATCH) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `At most ${MAX_BATCH} messages per batch` } }, 400);
    const out = (await Promise.all(body.map((m) => handleRpc(m, claims, ep)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handleRpc(body, claims, ep);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
});
