export function createWorkspace() {
  let slot
  return Object.freeze({
    registerView(read) {
      if (slot || typeof read !== 'function') throw new Error('View unavailable')
      const current = { read }
      slot = current
      return () => { if (slot === current) slot = undefined }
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
        const view = await workspace.snapshot()
        if (!owner(peer) || request.aborted) return finish(403)
        return finish(200, render(view))
      } catch {
        return finish(503)
      }
    }
  }
}
