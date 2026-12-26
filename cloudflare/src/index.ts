import type { InferEnv } from "cf/config";
import type config from "../cloudflare.config";
import { auth, authenticated, bearer, keys, limit } from "./auth";
import { fail } from "./http";
import { ingest } from "./ingest";
import { list, lookup, remove, save } from "./sites";
import { stats } from "./stats";

type Env = InferEnv<typeof config.worker> & { TT_PASSWORD?: string };

async function dashboard(request: Request, env: Env, url: URL) {
  if (!["HEAD", "GET"].includes(request.method)) fail(405, "method not allowed");
  if (url.pathname === "/js/script.js") {
    const asset = await env.ASSETS.fetch(request);
    const res = new Response(asset.body, asset);
    res.headers.set("Access-Control-Allow-Origin", "*");
    res.headers.set("Cache-Control", "public, max-age=3600");
    return res;
  }
  if (url.pathname.startsWith("/assets/")) fail(404, "not found");
  const signedIn = await authenticated(request, env.DB);
  if (url.pathname === "/login") {
    const next = url.searchParams.get("redirect") ?? "/";
    const safe = /^\/(?![\\/])/.test(next) && !/[\x00-\x1f]/.test(next);
    if (signedIn || !safe) return Response.redirect(new URL(signedIn ? (safe ? next : "/") : "/login", url).href, 302);
  } else if (!signedIn) {
    const match = url.pathname.match(/^\/sites\/([^/]+)$/);
    if (!match || !(await lookup(env.DB, decodeURIComponent(match[1])))?.public) {
      const login = new URL("/login", url);
      if (url.pathname !== "/") login.searchParams.set("redirect", url.pathname + url.search);
      return Response.redirect(login.href, 302);
    }
  }
  const shell = await env.ASSETS.fetch(new URL("/_shell.html", url).href);
  return new Response(request.method === "HEAD" ? null : shell.body, {
    status: shell.status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" },
  });
}

async function api(request: Request, env: Env, url: URL, headers: Headers) {
  const db = env.DB;
  const method = request.method;
  const path = url.pathname;
  const external = path.startsWith("/api/v1/");
  if (external || path === "/api/event") {
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    headers.set("Access-Control-Allow-Methods", external ? "GET, POST, PATCH, DELETE, OPTIONS" : "POST, OPTIONS");
    headers.set("Access-Control-Expose-Headers", "X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After");
    if (method === "OPTIONS") return new Response(null, { status: 204 });
    if (!external) {
      if (method !== "POST") fail(405, "method not allowed");
      return ingest(request, db, (await bearer(request, db))?.scope === "write");
    }
  }
  if ((method === "POST" || method === "PATCH") && path !== "/api/auth/logout" &&
      request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    fail(415, "expected application/json");
  }
  if (path.startsWith("/api/auth")) {
    // Never expose an unclaimed dashboard on a public deployment.
    if (path === "/api/auth/setup" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !env.TT_PASSWORD) {
      fail(403, "configure TT_PASSWORD before signing in");
    }
    return auth(request, db, env.TT_PASSWORD);
  }
  if (path === "/api/info" && method === "GET") {
    return Response.json({ geoip: { enabled: true, attribution: { text: "Cloudflare", url: "https://www.cloudflare.com/" } } });
  }
  const signedIn = !external && await authenticated(request, db);
  if (external) {
    const key = await bearer(request, db);
    if (!key) {
      headers.set("WWW-Authenticate", 'Bearer realm="tinytraffic"');
      fail(401, "missing or invalid API key");
    }
    if (method !== "GET" && key.scope !== "write") fail(403, "this API key is read-only");
    await limit(db, `key:${key.id}`, 600, headers);
  }
  if (path.startsWith("/api/keys")) {
    if (!signedIn) fail(401, "unauthorized");
    return keys(request, db);
  }
  const match = path.match(/^\/api\/(?:v1\/)?sites(?:\/([^/]+)(?:\/(.+))?)?$/);
  if (!match) fail(404, "not found");
  const [, ref, route = ""] = match;
  const viewer = !signedIn && !external;
  const restricted = route === "locations" || route === "live";
  if (viewer && (!ref || restricted || method !== "GET")) fail(401, "unauthorized");
  if (!ref) {
    if (method === "GET") return list(db);
    if (method === "POST") return save(request, db);
    fail(405, "method not allowed");
  }
  const site = await lookup(db, decodeURIComponent(ref));
  if (viewer) {
    if (!site?.public) fail(401, "unauthorized");
    const ip = request.headers.get("CF-Connecting-IP") ?? "local";
    await limit(db, `viewer:${ip}`, 300, headers);
  }
  if (!site) fail(404, "site not found");
  if (!route) {
    if (method === "GET" && !external) return Response.json(viewer ? { ...site, aliases: [] } : site);
    if (method === "PATCH") return save(request, db, site.id);
    if (method === "DELETE") return remove(db, site.id);
  }
  if (method === "DELETE" && /^aliases\/[^/]+$/.test(route)) return remove(db, site.id, decodeURIComponent(route.slice(8)));
  if (method === "GET" && route && !(restricted && external)) return stats(db, site, route, url.searchParams);
  fail(404, "not found");
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return new Response("ok");
    const headers = new Headers({ "Cache-Control": "no-store" });
    let response: Response;
    try {
      if (!url.pathname.startsWith("/api/")) return await dashboard(request, env, url);
      response = await api(request, env, url, headers);
    } catch (error) {
      if (error instanceof Response) response = error;
      else if (error instanceof URIError) response = Response.json({ error: "invalid path" }, { status: 400 });
      else {
        console.error("TinyTraffic request failed", error instanceof Error ? error.message : "unknown error");
        response = Response.json({ error: "internal error" }, { status: 500 });
      }
    }
    headers.forEach((value, key) => response.headers.set(key, value));
    return response;
  },
};
