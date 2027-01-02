export function createWorkspace() {
  let slot
  return Object.freeze({
    registerView(read, resolveSession) {
      if (slot || typeof read !== 'function') throw new Error('View unavailable')
      const current = { read, resolveSession }
      slot = current
      return () => { if (slot === current) slot = undefined }
    },
    async resolveSession(ref) {
      const current = slot
      if (typeof current?.resolveSession !== 'function') return null
      const target = await current.resolveSession(ref)
      if (!target || slot !== current) return null
      const {deviceId, instance, workspaceId, sessionId, local} = target
      const id = x => typeof x === 'string' && x.length > 0 && x.length <= 256 &&
        x.trim() === x && !/[\u0000-\u001f]/.test(x)
      if (typeof local !== 'boolean' || ![deviceId,workspaceId,sessionId].every(id) ||
          (!local && (typeof instance !== 'string' || !/^[a-f0-9]{32}$/.test(instance)))) return null
      return {deviceId, instance:local ? null : instance, workspaceId, sessionId, local}
    },
    async snapshot() {
      const current = slot
      if (!current) return { mode: 'shadow', cards: [], devices: [], pools: [] }
      const value = await current.read()
      if (slot !== current || !Array.isArray(value?.cards)) throw new Error('View changed')
      return value
    }
  })
}

const owner = peer => peer?.principal?.kind === 'owner' && !peer.signal?.aborted

export function boardRoute(workspace, render, connection) {
  return {
    kind: 'exact', path: '/plugins/company-policies/board', auth: 'required',
    async handler(request, response, peer) {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
      const finish = (status, body = '') => {
        response.statusCode = status
        response.end(body)
      }
      if (request.method !== 'GET') return finish(405)
      if (request.headers?.['sec-fetch-site'] === 'cross-site') return finish(403)
      try {
        if (peer == null && connection?.admit) {
          const { method, url, headers } = request
          const result = await connection.admit({ method, url, headers })
          if (!result?.rejection) peer = result?.peer
        }
        if (!owner(peer)) return finish(403)
        const ref = request.headers?.['x-company-session']
        if (ref !== undefined) {
          if (typeof ref !== 'string' || !/^[a-f0-9]{32}$/.test(ref)) return finish(400)
          const target = await workspace.resolveSession(ref)
          if (!owner(peer) || request.aborted) return finish(403)
          if (!target) return finish(409)
          response.setHeader('Content-Type', 'application/json; charset=utf-8')
          return finish(200, JSON.stringify(target))
        }
        const view = await workspace.snapshot()
        if (!owner(peer) || request.aborted) return finish(403)
        return finish(200, render(view))
      } catch {
        return finish(503)
      }
    }
  }
}

/**
 * The owner-facing route of the company backoff channel.
 *
 * It reads the backoff state of this machine and lets the owner set the
 * priority list. The same policy checks run as for a role inside the company
 * flow, so the route never widens what the infrastructure layer accepts.
 *
 * @param {object} service - the backoff service.
 * @param {object} [connection] - the Host connection, for owner admission.
 * @returns {object} the route.
 */
export function backoffRoute(service, connection) {
  const owner = peer => peer?.principal?.kind === 'owner' && !peer.signal?.aborted
  return {
    kind: 'exact', path: '/plugins/company-policies/backoff', auth: 'required',
    async handler(request, response, peer) {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      response.setHeader('X-Content-Type-Options', 'nosniff')
      const finish = (status, body = '') => {
        response.statusCode = status
        response.end(typeof body === 'string' ? body : JSON.stringify(body))
      }
      if (request.method === 'OPTIONS') return finish(204)
      try {
        if (peer == null && connection?.admit) {
          const { method, url, headers } = request
          const result = await connection.admit({ method, url, headers })
          if (!result?.rejection) peer = result?.peer
        }
        if (!owner(peer)) return finish(403, JSON.stringify({ ok: false, reason: 'owner-only' }))
        if (request.method === 'GET') return finish(200, JSON.stringify(service.snapshot()))
        if (request.method !== 'POST') return finish(405)
        const parts = []
        let length = 0
        for await (const part of request) {
          length += Buffer.byteLength(part)
          if (length > 8192) return finish(413)
          parts.push(Buffer.from(part))
        }
        let body
        try { body = JSON.parse(Buffer.concat(parts).toString()) } catch { return finish(400) }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) return finish(400)
        const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
        if (reason.length === 0 || reason.length > 200) return finish(400)
        if (body.op === 'setRoutes') {
          const result = await service.setRoutes({ provider: body.provider, models: body.models },
            { actor: 'owner', reason })
          return finish(result.ok ? 200 : 409, JSON.stringify(result))
        }
        if (body.op === 'clearCooldown') {
          const result = await service.clearCooldown(body.key, { actor: 'owner', reason })
          return finish(result.ok ? 200 : 409, JSON.stringify(result))
        }
        return finish(400)
      } catch {
        return finish(503, JSON.stringify({ ok: false, reason: 'unavailable' }))
      }
    }
  }
}
