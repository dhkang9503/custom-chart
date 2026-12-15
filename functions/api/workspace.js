import { createRemoteJWKSet, jwtVerify } from 'jose'

const reply = (body, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
let jwks, domain

export async function onRequest({ request, env }) {
  const { DB, ACCESS_TEAM, ACCESS_AUD } = env
  if (!DB || !ACCESS_TEAM || !ACCESS_AUD) return reply({ enabled: false })
  if (!/^[a-z0-9-]+$/i.test(ACCESS_TEAM)) return reply({ error: 'Invalid team' }, 500)
  const issuer = 'https://' + ACCESS_TEAM + '.cloudflareaccess.com'
  if (!jwks || domain !== issuer) {
    domain = issuer
    jwks = createRemoteJWKSet(new URL(issuer + '/cdn-cgi/access/certs'))
  }
  let user
  try {
    const { payload } = await jwtVerify(request.headers.get('Cf-Access-Jwt-Assertion') || '', jwks, {
      issuer,
      audience: ACCESS_AUD,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub'],
    })
    user = payload.sub
    if (!user) return reply({ error: 'Unauthorized' }, 401)
  } catch {
    return reply({ error: 'Unauthorized' }, 401)
  }
  if (request.method === 'GET') {
    const row = await DB.prepare('SELECT revision, data FROM workspace WHERE owner = ?')
      .bind(user)
      .first()
    return reply(row ? { revision: row.revision, data: JSON.parse(row.data) } : { revision: 0 })
  }
  if (request.method !== 'PUT') return reply({ error: 'Method not allowed' }, 405)
  if (
    request.headers.get('Origin') !== new URL(request.url).origin ||
    !request.headers.get('Content-Type')?.startsWith('application/json')
  )
    return reply({ error: 'Forbidden' }, 403)
  const body = await request.json().catch(() => null)
  if (!Number.isSafeInteger(body?.revision) || body.revision < 0 || !Array.isArray(body?.data?.drawings))
    return reply({ error: 'Invalid payload' }, 400)
  const data = JSON.stringify(body.data)
  if (new TextEncoder().encode(data).length > 512000) return reply({ error: 'Workspace too large' }, 413)
  const statement =
    body.revision === 0
      ? DB.prepare('INSERT OR IGNORE INTO workspace (owner, revision, data) VALUES (?, 1, ?)').bind(
          user,
          data,
        )
      : DB.prepare(
          'UPDATE workspace SET data = ?, revision = revision + 1 WHERE owner = ? AND revision = ?',
        ).bind(data, user, body.revision)
  const { meta } = await statement.run()
  return meta.changes === 1 ? reply({ revision: body.revision + 1 }) : reply({ error: 'Conflict' }, 409)
}
