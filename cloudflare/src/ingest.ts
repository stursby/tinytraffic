import { Temporal } from '@js-temporal/polyfill'
import Bowser from 'bowser'
import { isbot } from 'isbot'
import { body } from './http'
import { domain } from './sites'

const encoder = new TextEncoder()

// The Go limits are bytes, not JS code units. encodeInto stops at a whole code point.
function clip(value: string, limit: number): string {
  if (value.length * 3 <= limit) return value
  const bytes = new Uint8Array(limit)
  const { read } = encoder.encodeInto(value, bytes)
  return value.slice(0, read)
}

function encodeProps(raw: unknown): string {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return '' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
  const entries = Object.entries(raw)
  if (!entries.length) return ''
  const props = new Map<string, string>()
  for (const [key, value] of entries) {
    if (value == null) continue
    props.set(clip(key, 64), clip(typeof value === 'string' ? value : JSON.stringify(value), 500))
    if (props.size === 30) break
  }
  return JSON.stringify(Object.fromEntries(props))
}

const sources = new Map(Object.entries({
  't.co': 'Twitter', 'twitter.com': 'Twitter', 'x.com': 'Twitter',
  'facebook.com': 'Facebook', 'fb.com': 'Facebook', 'fb.me': 'Facebook',
  'instagram.com': 'Instagram', 'linkedin.com': 'LinkedIn', 'lnkd.in': 'LinkedIn',
  'reddit.com': 'Reddit', 'news.ycombinator.com': 'Hacker News', 'github.com': 'GitHub',
  'youtube.com': 'YouTube', 'youtu.be': 'YouTube', 'chatgpt.com': 'ChatGPT',
  'chat.openai.com': 'ChatGPT', 'perplexity.ai': 'Perplexity', 'claude.ai': 'Claude',
  'gemini.google.com': 'Gemini', 'copilot.microsoft.com': 'Copilot', 'bsky.app': 'Bluesky',
  'threads.net': 'Threads', 'threads.com': 'Threads', 'mastodon.social': 'Mastodon',
  'discord.com': 'Discord', 't.me': 'Telegram', 'telegram.org': 'Telegram',
  'pinterest.com': 'Pinterest', 'medium.com': 'Medium', 'substack.com': 'Substack',
  'dev.to': 'DEV', 'lobste.rs': 'Lobsters', 'producthunt.com': 'Product Hunt',
  'stackoverflow.com': 'Stack Overflow', 'v2ex.com': 'V2EX', 'zhihu.com': 'Zhihu',
  'weibo.com': 'Weibo', 'duckduckgo.com': 'DuckDuckGo', 'search.brave.com': 'Brave Search',
  'ecosia.org': 'Ecosia', 'kagi.com': 'Kagi', 'startpage.com': 'Startpage', 'mail.google.com': 'Gmail',
}))
const engines = { google: 'Google', bing: 'Bing', yahoo: 'Yahoo!', yandex: 'Yandex', baidu: 'Baidu', naver: 'Naver' }
const aliases = new Map(Object.entries({
  google: 'Google', bing: 'Bing', twitter: 'Twitter', x: 'Twitter', facebook: 'Facebook', fb: 'Facebook',
  instagram: 'Instagram', linkedin: 'LinkedIn', reddit: 'Reddit', hn: 'Hacker News', hackernews: 'Hacker News',
  github: 'GitHub', youtube: 'YouTube', chatgpt: 'ChatGPT', 'chatgpt.com': 'ChatGPT', perplexity: 'Perplexity',
  bluesky: 'Bluesky', producthunt: 'Product Hunt',
}))

function sourceForHost(host: string): string {
  const labels = host.split('.')
  // The longest known host has three labels. Specific services beat search engines.
  const known = sources.get(labels.slice(-3).join('.')) ?? sources.get(labels.slice(-2).join('.'))
  if (known) return known
  labels.pop()
  for (const [label, name] of Object.entries(engines)) {
    if (labels.includes(label)) return name
  }
  return host
}

function referrer(raw: string, pageHost: string): [string, string] {
  if (!raw) return ['', '']
  try {
    const url = new URL(raw)
    if (url.protocol === 'android-app:') return [url.host, url.host === 'com.google.android.gm' ? 'Gmail' : url.host]
    const host = url.hostname.replace(/^www\./, '')
    if (!['http:', 'https:'].includes(url.protocol) || host === pageHost) return ['', '']
    // Drop query strings and fragments, which can include credentials or personal data.
    return [host + decodeURIComponent(url.pathname).replace(/\/+$/, ''), sourceForHost(host)]
  } catch {
    return ['', '']
  }
}

const botPattern = /bot|crawl|spider|slurp|scrap|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|statuscake|curl|wget|httpie|python-|aiohttp|go-http-client|okhttp|java\/|axios|node-fetch|undici|libwww|httpclient|facebookexternalhit|embedly|preview|vercel|netlify|cloudflare|feed|rss|validator|checker|archive|ahrefs|semrush|mj12/i

function device(width: number, platform?: string): string {
  if (width <= 0) {
    if (platform === 'tablet') return 'Tablet'
    if (platform === 'mobile') return 'Mobile'
    return platform === 'desktop' ? 'Desktop' : ''
  }
  if (width < 576) return 'Mobile'
  if (width < 992) return 'Tablet'
  return width < 1440 ? 'Laptop' : 'Desktop'
}

function forwardedIP(headers: Headers): string | undefined {
  const ip = headers.get('X-Forwarded-For')?.split(',', 1)[0].trim()
  if (!ip) return
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip.split('.').every(n => Number(n) <= 255)) return ip
  if (/^[\da-f:.]+$/i.test(ip) && ip.includes(':')) {
    try { return new URL(`http://[${ip}]`).hostname.slice(1, -1) } catch { return }
  }
}

function location(cf: Request['cf']) {
  const country = cf?.country
  const lat = Number(cf?.latitude), lon = Number(cf?.longitude)
  const coords = Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0)
  return [country === 'XX' || country === 'T1' ? '' : country ?? '', cf?.region ?? '', cf?.city ?? '',
    coords ? Math.round(lat * 100) / 100 : null, coords ? Math.round(lon * 100) / 100 : null]
}

// Cache only completed reads: Workers cannot share in-flight I/O between requests.
const saltCache = new WeakMap<D1Database, { day: string, salts: Map<string, string> }>()

async function dailySalts(db: D1Database, utc: Temporal.PlainDate) {
  const day = utc.toString()
  const cached = saltCache.get(db)
  if (cached?.day === day) return cached.salts

  // UTC yesterday through tomorrow cover all local dates. Pre-create one extra
  // day and read back the winning salts if another isolate initialized them.
  const days = [-1, 0, 1, 2].map(days => utc.add({ days }).toString())
  const [, , result] = await db.batch<{ day: string, salt: string }>([
    db.prepare(`INSERT OR IGNORE INTO salts(day, salt) VALUES (?, ?), (?, ?), (?, ?), (?, ?)`)
      .bind(...days.flatMap(date => [date, crypto.randomUUID()])),
    db.prepare('DELETE FROM salts WHERE day < ?').bind(days[0]),
    db.prepare('SELECT day, salt FROM salts WHERE day BETWEEN ? AND ?').bind(days[0], days[3]),
  ])
  const salts = new Map(result.results.map(row => [row.day, row.salt]))
  saltCache.set(db, { day, salts })
  return salts
}

function localDate(instant: Temporal.Instant, timezone: string) {
  try { return instant.toZonedDateTimeISO(timezone).toPlainDate() }
  catch { return instant.toZonedDateTimeISO('UTC').toPlainDate() }
}

async function visitorID(salt: string, site: number, ip: string, ua: string) {
  const bytes = encoder.encode(JSON.stringify([salt, site, ip, ua]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return new DataView(digest).getBigUint64(0).toString()
}

// Session lookup and write must be a single statement across isolates. Yesterday's
// visitor ID survives only while its session stays active. Empty first-touch
// attribution is meaningful, so only fall back when there is no previous row.
// Two point lookups keep SQLite from scanning the site's entire last 30 minutes
// in timestamp order when a visitor has no recent events.
const insertEvent = `
  INSERT INTO events (ts, site_id, name, hostname, pathname, visitor_id, session_id,
    referrer, referrer_source, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
    country, region, city, latitude, longitude, browser, browser_version, os, os_version,
    device, screen_width, props)
  SELECT ?1, ?2, ?3, ?4, ?5, coalesce(visitor_id, ?6), coalesce(session_id, ?7),
    coalesce(referrer, ?8), coalesce(referrer_source, ?9), coalesce(utm_source, ?10),
    coalesce(utm_medium, ?11), coalesce(utm_campaign, ?12), coalesce(utm_content, ?13),
    coalesce(utm_term, ?14), ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26
  FROM (SELECT 1) LEFT JOIN (
    SELECT visitor_id, session_id, referrer, referrer_source, utm_source, utm_medium,
      utm_campaign, utm_content, utm_term
    FROM events WHERE rowid IN (
      (SELECT rowid FROM events WHERE site_id = ?2 AND visitor_id = ?6 AND ts > ?1 - 1800000
        ORDER BY ts DESC, rowid DESC LIMIT 1),
      (SELECT rowid FROM events WHERE site_id = ?2 AND visitor_id = ?27 AND ts > ?1 - 1800000
        ORDER BY ts DESC, rowid DESC LIMIT 1)
    )
    ORDER BY ts DESC, rowid DESC LIMIT 1
  ) ON 1`

export async function ingest(request: Request, db: D1Database, trusted: boolean): Promise<Response> {
  const p = await body(request)
  const strings = [p.n, p.name, p.u, p.url, p.d, p.domain, p.r, p.referrer]
  if (strings.some(v => v != null && typeof v !== 'string') ||
      [p.w, p.screen_width, p.h].some(v => v != null && !Number.isSafeInteger(v))) {
    return new Response('invalid payload', { status: 400 })
  }
  const name = String(p.n || p.name || '')
  const url = String(p.u || p.url || '')
  if (!name || !url) return new Response('missing name or url', { status: 400 })
  let page: URL, path: string
  try {
    page = new URL(url)
    if (page.protocol !== 'http:' && page.protocol !== 'https:') throw new Error()
    path = decodeURIComponent(page.pathname) + (p.h === 1 ? decodeURIComponent(page.hash) : '')
  } catch {
    return new Response('invalid url', { status: 400 })
  }

  // Don't reveal whether a domain exists or whether the event was discarded.
  const accepted = new Response(null, { status: 202 })
  const headers = request.headers
  const ua = headers.get('User-Agent') ?? ''
  if (ua.length < 20 || botPattern.test(ua) || isbot(ua) || headers.get('Sec-Purpose') === 'prefetch' ||
      headers.get('X-Purpose') === 'preview' || headers.get('X-Moz') === 'prefetch') return accepted

  const now = Date.now()
  const instant = Temporal.Instant.fromEpochMilliseconds(now)
  const domains = String(p.d || p.domain || page.hostname).split(',').map(domain).filter(Boolean)
  const { results: sites } = await db.prepare(`SELECT DISTINCT s.id, s.timezone FROM sites s
    JOIN domains d ON d.site_id = s.id WHERE d.domain IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(domains)).all<{ id: number, timezone: string }>()
  if (!sites.length) return accepted

  const edgeIP = headers.get('CF-Connecting-IP') ?? ''
  const ip = (trusted && forwardedIP(headers)) || edgeIP
  // Cloudflare's geolocation describes the connecting server, not a forwarded visitor.
  const geo = location(ip === edgeIP ? request.cf : undefined)
  const host = page.hostname.replace(/^www\./, '')
  const [ref, source] = referrer(String(p.r || p.referrer || ''), host)
  const query = page.searchParams
  const campaign = query.get('utm_source') || query.get('ref') || query.get('source')
  const origin = campaign ? aliases.get(campaign.toLowerCase()) ?? campaign : source
  const utm = ['source', 'medium', 'campaign', 'content', 'term'].map(k => clip(query.get(`utm_${k}`) ?? '', 255))
  const agent = Bowser.parse(ua)
  const width = Math.max(0, Math.min(65535, Number(p.w || p.screen_width || 0)))
  const props = encodeProps(p.p === undefined ? p.props : p.p)
  const salts = await dailySalts(db, localDate(instant, 'UTC'))
  const statements = await Promise.all(sites.map(async site => {
    const date = localDate(instant, site.timezone)
    const current = salts.get(date.toString())
    if (!current) throw new Error('Missing daily visitor salt')
    const previous = salts.get(date.subtract({ days: 1 }).toString())
    const visitor = await visitorID(current, site.id, ip, ua)
    const prevVisitor = previous ? await visitorID(previous, site.id, ip, ua) : null
    const session = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigUint64(0).toString()
    return db.prepare(insertEvent).bind(now, site.id, clip(name, 120), clip(host, 255), clip(path, 2000),
      visitor, session, clip(ref, 1000), clip(origin, 255), ...utm, ...geo,
      agent.browser.name ?? '', agent.browser.version?.split('.')[0] ?? '', agent.os.name ?? '',
      agent.os.version ?? '', device(width, agent.platform.type), width, props, prevVisitor)
  }))
  await db.batch(statements)
  return accepted
}
