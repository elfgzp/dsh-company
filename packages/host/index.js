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
