import { createSecureContext } from 'node:tls'
// The package subpath avoids Bun's built-in undici shim, which lacks compose().
import { Agent, Request as TransportRequest, fetch as fetchWithDispatcher } from 'undici/index.js'
import type { Dispatcher } from 'undici'
import type { RequestInit as TransportRequestInit } from 'undici'

const tlsOptions = {
  minVersion: 'TLSv1.3' as const,
  maxVersion: 'TLSv1.3' as const,
  ecdhCurve: 'X25519MLKEM768',
  rejectUnauthorized: true,
}

let agent: Agent | undefined

function getAgent() {
  if (!agent) {
    try {
      // Older Bun releases silently ignored the group option.
      let rejectsUnknownGroup = false
      try {
        createSecureContext({ ecdhCurve: 'docus-invalid-tls-group' })
      }
      catch {
        rejectsUnknownGroup = true
      }
      if (!rejectsUnknownGroup) throw new Error('TLS group control is unsupported')
      createSecureContext(tlsOptions)
      agent = new Agent({ connect: { ...tlsOptions, maxCachedSessions: 0 } })
    }
    catch (cause) {
      throw new Error('Docus HTTPS requires TLS 1.3 and X25519MLKEM768 support. Use Bun 1.4.5+ or a compatible Node/OpenSSL runtime.', { cause })
    }
  }
  return agent
}

/** Validate external MCP configuration while retaining internal paths and loopback HTTP. */
export function isExternalMcpUrl(value: string): boolean {
  if (!/^[a-z][a-z\d+.-]*:/i.test(value)) {
    if (value.startsWith('//') || value.includes('\\')) throw new Error('MCP requires an internal path or an HTTP(S) URL')
    return false
  }
  const url = new URL(value)
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('External MCP requires HTTPS; HTTP is supported only on loopback')
  }
  return true
}

/** The dispatcher guard runs before each connection, including fetch redirects. */
export function createTransportFetch(dispatcher: Dispatcher): typeof globalThis.fetch {
  return async (input, init) => {
    // SDKs and Giget pass URLs and RequestInit. Keep their original body source
    // in Undici's Request so redirects can replay JSON and multipart bodies.
    const request = typeof input === 'string' || input instanceof URL || input instanceof TransportRequest
      ? new TransportRequest(input, init as TransportRequestInit)
      : new TransportRequest(input.url, {
          method: input.method,
          headers: [...input.headers],
          body: input.body,
          duplex: 'half',
          signal: input.signal,
          redirect: input.redirect,
          ...init,
        } as TransportRequestInit)
    // Explicit initial HTTP remains available for existing local/plain HTTP features.
    let requiresHttps = new URL(request.url).protocol === 'https:'
    const guarded = dispatcher.compose(dispatch => (options, handler) => {
      const protocol = new URL(options.origin!).protocol
      if (protocol !== 'https:' && (requiresHttps || protocol !== 'http:')) {
        throw new Error('Docus refuses an HTTPS redirect to plaintext HTTP')
      }
      requiresHttps ||= protocol === 'https:'
      return dispatch(options, handler)
    })

    const response = await fetchWithDispatcher(request, { dispatcher: guarded })
    return response as unknown as Response
  }
}

export const secureFetch: typeof globalThis.fetch = async (input, init) => createTransportFetch(getAgent())(input, init)
