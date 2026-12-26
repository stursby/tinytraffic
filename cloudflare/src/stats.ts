import { Temporal } from "@js-temporal/polyfill";

const hour = 3_600_000;
const day = 24 * hour;
const columns = new Map(Object.entries({
  page: "pathname",
  hostname: "hostname",
  source: "referrer_source",
  referrer: "substr(referrer, 1, instr(referrer || '/', '/') - 1)",
  referrer_url: "referrer",
  utm_source: "utm_source",
  utm_medium: "utm_medium",
  utm_campaign: "utm_campaign",
  utm_content: "utm_content",
  utm_term: "utm_term",
  country: "country",
  region: "region",
  city: "city",
  browser: "browser",
  os: "os",
  device: "device",
}));

type Site = { id: number; timezone: string };
type Interval = "hour" | "day" | "month";
type Filter = { dim: string; value: string };
class InvalidQuery extends Error {}

function inZone(ms: number, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone);
}

async function parseQuery(db: D1Database, site: Site, params: URLSearchParams, now: number) {
  let timezone = site.timezone;
  let local: Temporal.ZonedDateTime;
  try {
    local = inZone(now, timezone);
  } catch {
    timezone = "UTC";
    local = inZone(now, timezone);
  }
  const today = local.startOfDay();
  const month = today.with({ day: 1 }).startOfDay();
  const period = params.get("period") || "30d";
  let start = today;
  let end = today.add({ days: 1 }).startOfDay();
  let interval: Interval = "day";
  switch (period) {
    case "today":
      interval = "hour";
      break;
    case "yesterday":
      start = today.subtract({ days: 1 }).startOfDay();
      end = today;
      interval = "hour";
      break;
    case "24h": {
      const current = local.with({ minute: 0, second: 0, millisecond: 0 });
      start = current.subtract({ hours: 23 });
      end = current.add({ hours: 1 });
      interval = "hour";
      break;
    }
    case "7d":
    case "30d":
    case "90d":
      start = today.subtract({ days: parseInt(period, 10) - 1 }).startOfDay();
      break;
    case "month":
      start = month;
      end = month.add({ months: 1 }).startOfDay();
      break;
    case "lastmonth":
      start = month.subtract({ months: 1 }).startOfDay();
      end = month;
      break;
    case "12mo":
      start = month.subtract({ months: 11 }).startOfDay();
      end = month.add({ months: 1 }).startOfDay();
      interval = "month";
      break;
    case "all":
    case "custom": {
      if (period === "all") {
        const first = await db.prepare("SELECT min(ts) AS ts FROM events WHERE site_id = ?")
          .bind(site.id).first<number>("ts");
        if (first != null) start = inZone(first, timezone).startOfDay();
      } else {
        const from = params.get("from") ?? "";
        const to = params.get("to") ?? "";
        const date = /^\d{4}-\d{2}-\d{2}$/;
        const invalid = new InvalidQuery("custom period needs from and to as YYYY-MM-DD");
        if (!date.test(from) || !date.test(to) || from > to) throw invalid;
        try {
          start = Temporal.PlainDate.from(from).toZonedDateTime(timezone);
          end = Temporal.PlainDate.from(to).add({ days: 1 }).toZonedDateTime(timezone);
        } catch {
          throw invalid;
        }
      }
      const span = end.epochMilliseconds - start.epochMilliseconds;
      interval = span <= 48 * hour ? "hour" : span <= 93 * day ? "day" : "month";
      if (interval === "month") start = start.with({ day: 1 }).startOfDay();
      break;
    }
    default:
      throw new InvalidQuery(`unknown period ${JSON.stringify(period)}`);
  }
  const override = params.get("interval");
  if (override === "hour" || override === "day" || override === "month") interval = override;

  const filters: Filter[] = [];
  for (const raw of params.getAll("f")) {
    const colon = raw.indexOf(":");
    if (colon < 0) continue;
    const dim = raw.slice(0, colon);
    if (!columns.has(dim) && !["entry_page", "exit_page", "event"].includes(dim)) {
      throw new InvalidQuery(`unknown filter ${JSON.stringify(dim)}`);
    }
    filters.push({ dim, value: raw.slice(colon + 1) });
  }
  // D1 allows at most 100 bound values, including the range and optional limit.
  if (filters.length > 96) throw new InvalidQuery("too many filters");
  const meta = {
    period, interval, timezone, filters,
    from: start.toPlainDate().toString(),
    to: end.subtract({ milliseconds: 1 }).toPlainDate().toString(),
  };
  return { id: site.id, start, end, meta };
}

type Query = Awaited<ReturnType<typeof parseQuery>>;

function pageRank(dim: string) {
  const order = dim === "entry_page" ? "ASC" : "DESC";
  return `row_number() OVER (PARTITION BY session_id ORDER BY ts ${order}, rowid ${order})`;
}

function where(q: Query, start = q.start.epochMilliseconds, end = q.end.epochMilliseconds) {
  // Session filters inspect the whole range, independently of other filters.
  const range = "site_id = ?1 AND ts >= ?2 AND ts < ?3";
  const conditions = [range];
  const args: (string | number)[] = [q.id, start, end];
  for (const { dim, value } of q.meta.filters) {
    // Unlike SQLite LIKE, GLOB is case-sensitive. Only * is a wildcard here.
    const glob = value.includes("*");
    args.push(glob ? value.replaceAll("[", "[[]").replaceAll("?", "[?]") : value);
    const match = `${glob ? "GLOB" : "="} ?${args.length}`;
    if (dim === "event") {
      conditions.push(`session_id IN (SELECT session_id FROM events WHERE ${range} AND name ${match})`);
    } else if (dim === "entry_page" || dim === "exit_page") {
      conditions.push(`session_id IN (SELECT session_id FROM (
        SELECT session_id, pathname, ${pageRank(dim)} AS rn FROM events
        WHERE ${range} AND name = 'pageview'
      ) WHERE rn = 1 AND pathname ${match})`);
    } else {
      conditions.push(`${columns.get(dim)} ${match}`);
    }
  }
  return { sql: conditions.join(" AND "), args };
}

const zero = {
  visitors: 0, visits: 0, pageviews: 0, views_per_visit: 0, bounce_rate: 0, visit_duration: 0,
};

// A constant bucket computes the aggregate with exactly the same session rules.
// A visit crossing buckets counts once, in the bucket of its first event.
async function metrics(db: D1Database, filter: ReturnType<typeof where>, bucket = "'total'") {
  const { results } = await db.prepare(`
    WITH e AS (
      SELECT visitor_id, session_id, name, ts, ${bucket} AS bucket FROM events WHERE ${filter.sql}
    ), v AS (
      SELECT bucket, count(DISTINCT visitor_id) AS visitors,
        count(*) FILTER (WHERE name = 'pageview') AS pageviews FROM e GROUP BY bucket
    ), s AS (
      SELECT min(bucket) AS bucket, count(*) AS n, (max(ts) - min(ts)) / 1000.0 AS duration
      FROM e GROUP BY session_id
    ), visits AS (
      SELECT bucket, count(*) AS visits, avg(CASE WHEN n = 1 THEN 100.0 ELSE 0 END) AS bounce_rate,
        avg(duration) AS visit_duration FROM s GROUP BY bucket
    )
    SELECT v.*, coalesce(visits, 0) AS visits, coalesce(1.0 * pageviews / visits, 0) AS views_per_visit,
      coalesce(bounce_rate, 0) AS bounce_rate, coalesce(visit_duration, 0) AS visit_duration
    FROM v LEFT JOIN visits USING (bucket)
  `).bind(...filter.args).all<typeof zero & { bucket: string }>();
  return new Map(results.map(({ bucket, ...values }) => [bucket, values]));
}

async function timeseries(db: D1Database, q: Query) {
  const { interval } = q.meta;
  const end = q.end.epochMilliseconds;
  const span = end - q.start.epochMilliseconds;
  const unit = interval === "hour" ? hour : interval === "day" ? day : 31 * day;
  if (span > 20_000 * unit) throw new InvalidQuery("too many timeseries points");

  // SQLite has no IANA timezone support. Shift each instant to local wall time
  // using only the offset changes in this range, including partial-hour DST.
  let offset = String(q.start.offsetNanoseconds / 1e6);
  const changes: string[] = [];
  let transition = q.start.getTimeZoneTransition("next");
  while (transition && transition.epochMilliseconds < end) {
    changes.push(`WHEN ts >= ${transition.epochMilliseconds} THEN ${transition.offsetNanoseconds / 1e6}`);
    transition = transition.getTimeZoneTransition("next");
  }
  if (changes.length) offset = `CASE ${changes.reverse().join(" ")} ELSE ${offset} END`;
  const length = interval === "hour" ? 13 : interval === "day" ? 10 : 7;
  const bucket = `substr(strftime('%Y-%m-%dT%H', (ts + ${offset}) / 1000.0, 'unixepoch'), 1, ${length})`;
  const byBucket = await metrics(db, where(q), bucket);
  const points = [];
  const step = interval === "hour" ? { hours: 1 } : interval === "day" ? { days: 1 } : { months: 1 };
  for (let t = q.start; t.epochMilliseconds < end; t = t.add(step)) {
    const date = t.toPlainDateTime().toString({ smallestUnit: "second" });
    points.push({ date, ...(byBucket.get(date.slice(0, length)) ?? zero) });
  }
  return points;
}

async function breakdown(db: D1Database, q: Query, dim: string, limit: number) {
  const { sql, args } = where(q);
  const boundary = dim === "entry_page" || dim === "exit_page";
  const condition = boundary || dim === "page" ? `${sql} AND name = 'pageview'` : sql;
  let source = `events WHERE ${condition}`;
  let value = columns.get(dim);
  let count = "count(*) FILTER (WHERE name = 'pageview')";
  if (boundary) {
    value = "pathname";
    source = `(SELECT visitor_id, pathname, ${pageRank(dim)} AS rn FROM events WHERE ${condition}) WHERE rn = 1`;
    count = "count(*)";
  } else if (dim === "event") {
    value = "name";
    source += " AND name <> 'pageview'";
    count = "count(*)";
  } else if (!value) {
    throw new InvalidQuery(`unknown dimension ${JSON.stringify(dim)}`);
  }
  const links = dim === "referrer" ? ", count(DISTINCT referrer) FILTER (WHERE instr(referrer, '/')) AS links" : "";
  const [rows, total] = await db.batch<Record<string, string | number>>([
    db.prepare(`SELECT ${value} AS value, count(DISTINCT visitor_id) AS visitors, ${count} AS count${links}
      FROM ${source} GROUP BY 1 ORDER BY visitors DESC, count DESC, value LIMIT ?`).bind(...args, limit),
    db.prepare(`SELECT count(DISTINCT visitor_id) AS total_visitors FROM events WHERE ${condition}`).bind(...args),
  ]);
  for (const row of rows.results) if (row.links === 0) delete row.links;
  return { rows: rows.results, total_visitors: total.results[0].total_visitors };
}

async function live(db: D1Database, site: number, now: number, feed: boolean) {
  const since = now - 5 * 60_000;
  const visitors = await db.prepare(`SELECT count(DISTINCT visitor_id) AS visitors FROM events
    WHERE site_id = ? AND ts >= ?`).bind(site, since).first<number>("visitors");
  if (!feed) return { visitors };

  // Only the activity feed is limited to five minutes. Look back six hours
  // for the entry source and totals of sessions still active in that window.
  const [sessions, events] = await db.batch<Record<string, string | number | null>>([
    db.prepare(`WITH active AS (
      SELECT session_id FROM events WHERE site_id = ?1 AND ts >= ?2
      GROUP BY session_id ORDER BY max(ts) DESC LIMIT 300
    ), ranked AS (
      SELECT session_id AS id, country, region, city, browser, os, device, ts AS last_seen,
        first_value(latitude) OVER located AS lat, first_value(longitude) OVER located AS lon,
        first_value(pathname) OVER (PARTITION BY session_id ORDER BY name = 'pageview' DESC, ts DESC, rowid DESC) AS page,
        first_value(referrer_source) OVER arrival AS source, first_value(referrer) OVER arrival AS referrer,
        count(*) FILTER (WHERE name = 'pageview') OVER visit AS pageviews,
        count(*) FILTER (WHERE name <> 'pageview') OVER visit AS events,
        min(ts) OVER visit AS started_at,
        row_number() OVER (PARTITION BY session_id ORDER BY ts DESC, rowid DESC) AS rn
      FROM events WHERE site_id = ?1 AND ts >= ?3 AND session_id IN (SELECT session_id FROM active)
      WINDOW visit AS (PARTITION BY session_id), arrival AS (visit ORDER BY ts, rowid),
        located AS (visit ORDER BY latitude IS NULL, ts DESC, rowid DESC)
    ) SELECT id, country, region, city, round(lat, 2) AS lat, round(lon, 2) AS lon,
      page, source, referrer, browser, os, device, pageviews, events, started_at, last_seen
      FROM ranked WHERE rn = 1 ORDER BY last_seen DESC`).bind(site, since, now - 6 * hour),
    db.prepare(`SELECT ts, session_id AS session, name, pathname AS page FROM events
      WHERE site_id = ? AND ts >= ? ORDER BY ts DESC, rowid DESC LIMIT 50`).bind(site, since),
  ]);
  return {
    visitors,
    sessions: sessions.results.map(s => ({ ...s,
      started_at: new Date(Number(s.started_at)).toISOString(),
      last_seen: new Date(Number(s.last_seen)).toISOString(),
    })),
    events: events.results.map(e => ({ ...e, ts: new Date(Number(e.ts)).toISOString() })),
  };
}

export async function stats(db: D1Database, site: Site, route: string, params: URLSearchParams): Promise<Response> {
  const now = Date.now();
  try {
    if (route === "realtime" || route === "live") {
      return Response.json(await live(db, site.id, now, route === "live"));
    }
    const q = await parseQuery(db, site, params, now);
    if (route === "aggregate") {
      const start = q.start.epochMilliseconds;
      const end = q.end.epochMilliseconds;
      const span = (now > start && now < end ? now : end) - start;
      const current = (await metrics(db, where(q))).get("total") ?? zero;
      const previous = q.meta.period === "all" ? null :
        (await metrics(db, where(q, start - span, start))).get("total") ?? zero;
      return Response.json({ query: q.meta, current, previous });
    }
    if (route === "timeseries") {
      return Response.json({ query: q.meta, points: await timeseries(db, q) });
    }
    const raw = params.get("limit") ?? "";
    const limit = /^\+?\d+$/.test(raw) && Number(raw) <= 1000 ? Number(raw) : 0;
    if (route.startsWith("breakdown/")) {
      return Response.json(await breakdown(db, q, route.slice("breakdown/".length), limit || 10));
    }
    if (route === "locations") {
      const { sql, args } = where(q);
      const { results } = await db.prepare(`SELECT country, city, round(avg(latitude), 2) AS lat,
        round(avg(longitude), 2) AS lon, count(DISTINCT visitor_id) AS visitors
        FROM events WHERE ${sql} AND latitude IS NOT NULL
        GROUP BY country, city ORDER BY visitors DESC, country, city LIMIT ?`).bind(...args, limit || 200).all();
      return Response.json({ points: results });
    }
    throw new InvalidQuery("unknown stats route");
  } catch (error) {
    if (!(error instanceof InvalidQuery)) throw error;
    return Response.json({ error: error.message }, { status: 400 });
  }
}

type Summary = { visitors_24h: number; sparkline: number[] };

export async function overview(db: D1Database): Promise<Map<number, Summary>> {
  const now = Date.now();
  const end = Math.floor(now / hour) * hour;
  // The sparkline uses complete UTC hours; the total is a rolling 24 hours.
  const { results } = await db.prepare(`
    SELECT site_id, CAST((ts - ?1) / 3600000 AS INTEGER) AS h, count(DISTINCT visitor_id) AS visitors
    FROM events WHERE ts >= ?1 AND ts < ?2 GROUP BY site_id, h
    UNION ALL
    SELECT site_id, -1, count(DISTINCT visitor_id) FROM events WHERE ts >= ?3 GROUP BY site_id
  `).bind(end - day, end, now - day).all<{ site_id: number; h: number; visitors: number }>();
  const summaries = new Map<number, Summary>();
  for (const { site_id, h, visitors } of results) {
    let summary = summaries.get(site_id);
    if (!summary) {
      summary = { visitors_24h: 0, sparkline: Array(24).fill(0) };
      summaries.set(site_id, summary);
    }
    if (h === -1) summary.visitors_24h = visitors;
    else summary.sparkline[h] = visitors;
  }
  return summaries;
}
