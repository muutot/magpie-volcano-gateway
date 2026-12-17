// mock-gateway.mjs — a local HTTP stand-in for the Volcano Gateway, for the tests.
import http from "node:http"

/**
 * startGateway(handler): listens on an ephemeral 127.0.0.1 port and answers each
 * request with what handler(call) returns:
 *   { status?, json?, text?, headers?, delayMs?, hang? }
 * call = { method, path, query, headers }. Every call is kept in `requests`.
 * Returns { root, base, requests, close() } where base is root + "/v1".
 */
export async function startGateway(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const call = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
    }
    requests.push(call)
    let out
    try {
      out = (await handler(call)) ?? { status: 404, text: "not found" }
    } catch (e) {
      out = { status: 500, text: String(e?.message || e) }
    }
    if (out.hang) return
    if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs))
    if (res.destroyed) return
    const headers = { ...(out.headers ?? {}) }
    let body = ""
    if (out.json !== undefined) {
      body = JSON.stringify(out.json)
      headers["content-type"] ??= "application/json; charset=utf-8"
    } else if (out.text !== undefined) {
      body = String(out.text)
      headers["content-type"] ??= "text/plain; charset=utf-8"
    }
    res.writeHead(out.status ?? 200, headers)
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  const root = `http://127.0.0.1:${port}`
  return {
    root,
    base: root + "/v1",
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
