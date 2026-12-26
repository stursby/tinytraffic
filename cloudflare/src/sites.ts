import { body, fail } from "./http";
import { overview } from "./stats";

export function domain(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "");
}

type SiteRow = { id: number; domain: string; timezone: string; created_at: string; public: number; aliases: string };
const selectSites = `SELECT s.*, (SELECT json_group_array(domain ORDER BY domain) FROM domains
  WHERE site_id = s.id AND domain <> s.domain) AS aliases FROM sites s`;

function siteData(row: SiteRow) {
  return { ...row, public: Boolean(row.public), aliases: JSON.parse(row.aliases) as string[] };
}

export async function lookup(db: D1Database, ref: string) {
  const row = await db.prepare(`${selectSites} WHERE s.id = COALESCE(
    (SELECT site_id FROM domains WHERE domain = ?), ?)`).bind(domain(ref), /^\d+$/.test(ref) ? ref : null).first<SiteRow>();
  return row && siteData(row);
}

export async function list(db: D1Database) {
  const { results } = await db.prepare(selectSites).all<SiteRow>();
  const counts = await overview(db);
  return Response.json(results.map(row => ({
    ...siteData(row), visitors_24h: 0, sparkline: Array(24).fill(0), ...counts.get(row.id),
  })).sort((a, b) => b.visitors_24h - a.visitors_24h || a.domain.localeCompare(b.domain)));
}

export async function save(request: Request, db: D1Database, id?: number) {
  const data = await body(request);
  const name = typeof data.domain === "string" ? domain(data.domain) : "";
  if ((!id || data.domain !== undefined) && (!/^[a-z0-9.:-]{3,253}$/.test(name) || (!name.includes(".") && name !== "localhost"))) {
    fail(400, "enter a domain like example.com");
  }
  const zone = data.timezone ?? "";
  if (typeof zone !== "string") fail(400, "unknown timezone");
  if (zone) {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); }
    catch { fail(400, "unknown timezone"); }
  }
  if (data.public !== undefined && typeof data.public !== "boolean") fail(400, "invalid public flag");
  if (id && !name && !zone && data.public === undefined) fail(400, "nothing to change: send a domain, timezone or public");
  try {
    const result = id
      ? await db.prepare(`UPDATE sites SET domain = coalesce(?,domain), timezone = coalesce(?,timezone),
          public = coalesce(?,public) WHERE id = ? RETURNING id`)
          .bind(name || null, zone || null, data.public === undefined ? null : Number(data.public), id).first<{id:number}>()
      : await db.prepare("INSERT INTO sites(domain,timezone) VALUES (?,?) RETURNING id")
          .bind(name, zone || "UTC").first<{id:number}>();
    if (!result) fail(404, "site not found");
    return Response.json(await lookup(db, String(result.id)), { status: id ? 200 : 201 });
  } catch (err) {
    if (err instanceof Error && err.message.includes("UNIQUE constraint failed")) fail(409, "a site already uses this domain");
    throw err;
  }
}

export async function remove(db: D1Database, id: number, alias?: string) {
  if (!alias) {
    await db.prepare("DELETE FROM sites WHERE id = ?").bind(id).run();
    return Response.json({ ok: true });
  }
  const result = await db.prepare(`DELETE FROM domains WHERE site_id = ? AND domain = ?
    AND domain <> (SELECT domain FROM sites WHERE id = ?)`).bind(id, domain(alias), id).run();
  if (!result.meta.changes) fail(404, "alias not found");
  return Response.json(await lookup(db, String(id)));
}
