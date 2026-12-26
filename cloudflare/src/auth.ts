import { body, fail } from './http'

const encoder = new TextEncoder()
const sessionTTL = 30 * 24 * 60 * 60
const iterations = 100_000 // Workers' PBKDF2 iteration ceiling

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_')
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}

export async function limit(db: D1Database, key: string, max: number, headers: Headers): Promise<void> {
  const [, counter] = await db.batch<{ hits: number; retry: number }>([
    db.prepare('DELETE FROM rate_limits WHERE expires_at <= unixepoch()'),
    db.prepare(`INSERT INTO rate_limits (key_hash, expires_at, hits) VALUES (?, unixepoch() + 60, 1)
      ON CONFLICT(key_hash) DO UPDATE SET hits = hits + 1
      RETURNING hits, expires_at - unixepoch() AS retry`).bind(await digest(key)),
  ])
  const { hits, retry } = counter.results[0]
  headers.set('X-RateLimit-Limit', String(max))
  headers.set('X-RateLimit-Remaining', String(Math.max(0, max - hits)))
  if (hits > max) {
    headers.set('Retry-After', String(retry))
    fail(429, 'rate limit exceeded')
  }
}

type Password = { salt: string; iterations: number; password_hash: string }

async function derive(password: string, salt: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations }, key, 256,
  )
  return btoa(String.fromCharCode(...new Uint8Array(bits)))
}

async function setPassword(db: D1Database, password: unknown, previous?: Password): Promise<Password | null> {
  if (typeof password !== 'string' || encoder.encode(password).length < 8) {
    fail(400, 'password must be at least 8 characters')
  }
  const salt = randomToken()
  const hash = await derive(password, salt, iterations)
  // Only the first setup wins. A password change must still match the verified version.
  const statement = previous
    ? db.prepare(`UPDATE dashboard_password SET salt = ?, iterations = ?, password_hash = ?
        WHERE salt = ? RETURNING *`).bind(salt, iterations, hash, previous.salt)
    : db.prepare(`INSERT INTO dashboard_password (id, salt, iterations, password_hash)
        VALUES (1, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING *`).bind(salt, iterations, hash)
  return statement.first<Password>()
}

function session(request: Request): string | undefined {
  return request.headers.get('Cookie')?.match(/(?:^|;\s*)tt_session=([\w-]{32})(?:;|$)/)?.[1]
}

export async function authenticated(request: Request, db: D1Database): Promise<boolean> {
  const token = session(request)
  if (!token) return false
  return !!await db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > unixepoch()')
    .bind(await digest(token)).first()
}

function cookie(request: Request, token: string): Response {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return Response.json({ ok: true }, {
    headers: { 'Set-Cookie': `tt_session=${token}; Path=/; Max-Age=${token ? sessionTTL : 0}; HttpOnly; SameSite=Lax${secure}` },
  })
}

async function signIn(request: Request, db: D1Database, password: Password): Promise<Response> {
  const token = randomToken()
  // Don't revive a session if another request changed the password during verification.
  const [, result] = await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at <= unixepoch()'),
    db.prepare(`INSERT INTO sessions (token_hash, expires_at)
      SELECT ?, unixepoch() + ? FROM dashboard_password WHERE salt = ?`)
      .bind(await digest(token), sessionTTL, password.salt),
  ])
  if (!result.meta.changes) fail(401, 'unauthorized')
  return cookie(request, token)
}

export async function auth(request: Request, db: D1Database, initialPassword?: string): Promise<Response> {
  const path = new URL(request.url).pathname
  const readPassword = () => db.prepare('SELECT * FROM dashboard_password').first<Password>()
  let stored = await readPassword()
  if (!stored && initialPassword) {
    stored = await setPassword(db, initialPassword) ?? await readPassword()
  }
  if (request.method === 'GET' && path === '/api/auth') {
    return Response.json({ needs_setup: !stored, authenticated: await authenticated(request, db) })
  }
  if (request.method !== 'POST') fail(404, 'not found')
  if (path === '/api/auth/logout') {
    const token = session(request)
    if (token) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await digest(token)).run()
    return cookie(request, '')
  }
  if (path === '/api/auth/setup') {
    const { password } = await body(request)
    if (stored) fail(409, 'already set up')
    const created = await setPassword(db, password)
    if (!created) fail(409, 'already set up')
    return signIn(request, db, created)
  }
  const changing = path === '/api/auth/password'
  if (!changing && path !== '/api/auth/login') fail(404, 'not found')
  if (changing && !await authenticated(request, db)) fail(401, 'unauthorized')
  const { password, new_password } = await body(request)
  await limit(db, `login:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`, 10, new Headers())
  if (!stored || typeof password !== 'string' || !crypto.subtle.timingSafeEqual(
    encoder.encode(await derive(password, stored.salt, stored.iterations)), encoder.encode(stored.password_hash),
  )) {
    fail(401, changing ? 'current password is wrong' : 'wrong password')
  }
  if (changing) {
    stored = await setPassword(db, new_password, stored)
    if (!stored) fail(401, 'unauthorized')
  }
  return signIn(request, db, stored)
}

const keyFields = 'id, name, prefix, scope, created_at, last_used_at'

export async function keys(request: Request, db: D1Database): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path === '/api/keys' && request.method === 'GET') {
    const keys = await db.prepare(`SELECT ${keyFields} FROM api_keys ORDER BY id DESC`).all()
    return Response.json(keys.results)
  }
  if (path === '/api/keys' && request.method === 'POST') {
    const data = await body(request)
    const name = typeof data.name === 'string' ? data.name.trim() : ''
    if (!name || encoder.encode(name).length > 100) fail(400, 'give the key a name (up to 100 characters)')
    const scope = data.scope === '' ? 'read' : data.scope ?? 'read'
    if (scope !== 'read' && scope !== 'write') fail(400, 'scope must be "read" or "write"')
    const token = `tt_${randomToken()}`
    const key = await db.prepare(`INSERT INTO api_keys (name, prefix, token_hash, scope, created_at)
      VALUES (?, ?, ?, ?, ?) RETURNING ${keyFields}`)
      .bind(name, token.slice(0, 9), await digest(token), scope, new Date().toISOString()).first()
    return Response.json({ key, token }, { status: 201 })
  }
  const match = path.match(/^\/api\/keys\/([^/]+)$/)
  if (match && request.method === 'DELETE') {
    const id = Number(match[1])
    if (!/^-?\d+$/.test(match[1]) || !Number.isSafeInteger(id)) fail(400, 'invalid key id')
    const result = await db.prepare('DELETE FROM api_keys WHERE id = ?').bind(id).run()
    if (!result.meta.changes) fail(404, 'key not found')
    return Response.json({ ok: true })
  }
  fail(404, 'not found')
}

export async function bearer(request: Request, db: D1Database): Promise<{ id: number; scope: string } | null> {
  const token = request.headers.get('Authorization')?.match(/^Bearer\s+(tt_[\w-]{32})$/)?.[1]
  if (!token) return null
  const key = await db.prepare('SELECT id, scope, last_used_at FROM api_keys WHERE token_hash = ?')
    .bind(await digest(token)).first<{ id: number; scope: string; last_used_at: string | null }>()
  if (!key) return null
  const cutoff = new Date(Date.now() - 60_000).toISOString()
  if (!key.last_used_at || key.last_used_at < cutoff) {
    await db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
      .bind(new Date().toISOString(), key.id, cutoff).run()
  }
  return { id: key.id, scope: key.scope }
}
