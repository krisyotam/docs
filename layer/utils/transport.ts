import { createSecureContext } from 'node:tls'
import { BlockList, isIP } from 'node:net'
// The package subpath avoids Bun's built-in undici shim, which lacks compose().
import { Agent, ProxyAgent, Request as TransportRequest, fetch as fetchWithDispatcher } from 'undici/index.js'
import type { Dispatcher } from 'undici'
import type { RequestInit as TransportRequestInit } from 'undici'

const tlsOptions = {
  minVersion: 'TLSv1.3' as const,
  maxVersion: 'TLSv1.3' as const,
  ecdhCurve: 'X25519MLKEM768',
  rejectUnauthorized: true,
}

let agent: Dispatcher | undefined

/** Bun's documented HTTP(S)/ALL_PROXY and NO_PROXY routing, without logging values. */
export function getProxyUrl(url: URL, env: NodeJS.ProcessEnv): URL | undefined {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  for (const entry of (env.no_proxy || env.NO_PROXY || '').split(/[,\s]+/).filter(Boolean)) {
    if (entry === '*') return
    if (entry.includes('/')) {
      const [network, prefix] = entry.split('/')
      const family = isIP(network!)
      const bits = Number(prefix)
      if (family && family === isIP(host) && Number.isInteger(bits) && bits >= 0 && bits <= (family === 6 ? 128 : 32)) {
        const block = new BlockList()
        block.addSubnet(network!, bits, family === 6 ? 'ipv6' : 'ipv4')
        if (block.check(host, family === 6 ? 'ipv6' : 'ipv4')) return
      }
      continue
    }
    const match = entry.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/)
    if (match && match[2] !== port) continue
    const name = (match?.[1] || entry).replace(/^\*?\./, '').replace(/^\[|\]$/g, '').toLowerCase()
    if (host === name || host.endsWith(`.${name}`)) return
  }
  const value = (url.protocol === 'https:' ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY) || env.all_proxy || env.ALL_PROXY
  if (!value) return
  let proxy: URL
  try {
    proxy = new URL(value)
  }
  catch {
    throw new Error('Docus proxy URL is invalid')
  }
  if (proxy.protocol === 'http:' || proxy.protocol === 'https:') return proxy
}

function runtimeProxy(url: URL) {
  if (process.versions.bun || process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy') || /(?:^|\s)--use-env-proxy(?:\s|$)/.test(process.env.NODE_OPTIONS || '')) {
    return getProxyUrl(url, process.env)
  }
}

/** Tests inject a nonsecret proxy resolver before constructing any dispatcher. */
export function createSecureDispatcher(resolveProxy: (url: URL) => URL | undefined = runtimeProxy): Dispatcher {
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
  const direct = new Agent({ connect: { ...tlsOptions, maxCachedSessions: 0 } })
  const proxies = new Map<string, ProxyAgent>()
  return direct.compose(dispatch => (options, handler) => {
    const proxy = resolveProxy(new URL(options.origin!))
    if (!proxy) return dispatch(options, handler)
    const key = proxy.toString()
    let dispatcher = proxies.get(key)
    if (!dispatcher) {
      dispatcher = new ProxyAgent({
        uri: key,
        headers: proxy.username || proxy.password
          ? { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` }
          : undefined,
        proxyTunnel: false,
        requestTls: { ...tlsOptions, maxCachedSessions: 0 },
        proxyTls: { ...tlsOptions, maxCachedSessions: 0 },
      })
      proxies.set(key, dispatcher)
    }
    return dispatcher.dispatch(options, handler)
  })
}

function getAgent() {
  if (!agent) {
    try {
      agent = createSecureDispatcher()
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
    // Bun accepts URL userinfo as Basic auth; Node fetch rejects it.
    if (process.versions.bun && (typeof input === 'string' || input instanceof URL)) {
      const url = new URL(input)
      if (url.username || url.password) {
        const headers = new Headers(init?.headers)
        if (!headers.has('authorization')) {
          headers.set('authorization', `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`)
        }
        url.username = ''
        url.password = ''
        input = url
        init = { ...init, headers }
      }
    }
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
