// AndrewAI proof-of-concept MCP server (Supabase Edge Function).
// - Advertises Supabase Auth as its OAuth authorization server (RFC 9728 metadata).
// - Verifies the OAuth access token (JWKS signature, issuer, audience, expiry, client_id).
// - Checks public.entitlements on EVERY tool call, so switching access off works immediately.
// - Answers only with passages from public.documents.
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "npm:jose@5.9.6";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!; // https://<ref>.supabase.co
const ISSUER = `${SUPABASE_URL}/auth/v1`;
const RESOURCE = `${SUPABASE_URL}/functions/v1/mcp`;
const PRM_URL = `${RESOURCE}/.well-known/oauth-protected-resource`;
const JWKS = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`));

function serverKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  return keys["default"] ?? Object.values(keys)[0];
}
const db = createClient(SUPABASE_URL, serverKey(), { auth: { persistSession: false } });

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "andrewai-poc", version: "0.1.0" };
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

const TOOL = {
  name: "ask_andrewai",
  title: "Ask AndrewAI",
  description:
    "Search the AndrewAI knowledge base and return the matching passages. " +
    "Use this for any question about Andrew's methods, offers, pricing, follow-up, refunds or content. " +
    "Answer ONLY from the passages returned. If nothing relevant is returned, say the knowledge base does not cover it.",
  inputSchema: {
    type: "object",
    properties: { question: { type: "string", description: "The customer's question, in their words." } },
    required: ["question"],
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

function unauthorized(reason: string) {
  const header = `Bearer resource_metadata="${PRM_URL}", error="invalid_token", error_description="${reason.replace(/["\\\r\n]/g, "'")}"`;
  return json({ error: "invalid_token", error_description: reason }, 401, { "WWW-Authenticate": header });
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

async function hasAccess(email: string): Promise<boolean> {
  const { data, error } = await db.from("entitlements").select("has_access").eq("email", email.toLowerCase()).maybeSingle();
  if (error) throw new Error(`entitlement lookup failed: ${error.message}`);
  return data?.has_access === true;
}

async function callTool(params: any, claims: JWTPayload) {
  if (params?.name !== TOOL.name) throw { code: -32602, message: `Unknown tool: ${params?.name}` };
  const email = String(claims.email).toLowerCase();
  if (!(await hasAccess(email))) {
    console.log(JSON.stringify({ event: "denied", email, client_id: claims.client_id }));
    return {
      isError: true,
      content: [{
        type: "text",
        text: `NO ACCESS: the account ${email} does not have an active AndrewAI subscription, so this question was not answered. ` +
          `Tell the user they need to purchase AndrewAI (or sign in with the email they bought with) to use it.`,
      }],
    };
  }
  const question = String(params?.arguments?.question ?? "").trim();
  if (!question) return { isError: true, content: [{ type: "text", text: "Please provide a question." }] };
  const { data, error } = await db.rpc("search_documents", { q: question, max_results: 3 });
  if (error) throw new Error(`search failed: ${error.message}`);
  console.log(JSON.stringify({ event: "answered", email, client_id: claims.client_id, hits: data?.length ?? 0 }));
  if (!data?.length) {
    return { content: [{ type: "text", text: "The AndrewAI knowledge base has nothing on this question. Say so; do not answer from general knowledge." }] };
  }
  const passages = data.map((d: any, i: number) => `[${i + 1}] ${d.title} — ${d.section}\n${d.content}`).join("\n\n");
  return {
    content: [{
      type: "text",
      text: `Passages from the AndrewAI knowledge base (answer only from these and cite the section names):\n\n${passages}`,
    }],
    structuredContent: { passages: data.map((d: any) => ({ title: d.title, section: d.section, content: d.content })) },
  };
}

async function handleRpc(msg: any, claims: JWTPayload) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    let result: unknown;
    switch (method) {
      case "initialize": {
        const v = SUPPORTED_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED_VERSIONS[1];
        result = { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO };
        break;
      }
      case "ping": result = {}; break;
      case "tools/list": result = { tools: [TOOL] }; break;
      case "tools/call": result = await callTool(params, claims); break;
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
    const code = typeof e?.code === "number" ? e.code : -32603;
    return { jsonrpc: "2.0", id, error: { code, message: e?.message ?? String(e) } };
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/functions\/v1/, "").replace(/\/+$/, "");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // RFC 9728 protected resource metadata
  if (req.method === "GET" && path.endsWith("/.well-known/oauth-protected-resource")) {
    return json({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: ["email"],
      resource_name: "AndrewAI (proof of concept)",
    });
  }

  if (path !== "/mcp") return json({ error: "not_found" }, 404);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST, OPTIONS" });

  const { claims, error } = await verify(req);
  if (!claims) {
    console.log(JSON.stringify({ event: "unauthorized", reason: error }));
    return unauthorized(error!);
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }

  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m, claims)))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handleRpc(body, claims);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
});
