import assert from 'node:assert/strict'
import { afterEach, test, mock } from 'node:test'
import tls from 'node:tls'
import { MockAgent } from 'undici/index.js'
import { createGateway } from '@ai-sdk/gateway'
import { createMCPClient } from '@ai-sdk/mcp'
import { createTransportFetch, isExternalMcpUrl, secureFetch } from '../layer/utils/transport.ts'

afterEach(() => mock.restoreAll())

test('MCP permits internal paths, HTTPS and loopback HTTP only', () => {
  for (const value of ['/mcp', '/docs/mcp', 'mcp']) assert.equal(isExternalMcpUrl(value), false)
  for (const value of ['https://docs.example/mcp', 'HTTPS://docs.example/mcp', 'http://localhost:3000/mcp', 'http://127.1/mcp', 'http://[::1]/mcp']) {
    assert.equal(isExternalMcpUrl(value), true)
  }
  for (const value of ['http://docs.example/mcp', 'http://localhost.example/mcp', 'http://0.0.0.0/mcp', '//docs.example/mcp', '/\\docs.example/mcp', 'ftp://docs.example/mcp']) {
    assert.throws(() => isExternalMcpUrl(value))
  }
})

test('real connector receives a TLS 1.3 hybrid-only policy without sending traffic', async () => {
  const seen: tls.ConnectionOptions[] = []
  mock.method(tls, 'connect', (options: tls.ConnectionOptions) => {
    seen.push(options)
    throw new Error('synthetic connector stop')
  })
  await assert.rejects(secureFetch('https://transport.example/policy'))
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.minVersion, 'TLSv1.3')
  assert.equal(seen[0]!.maxVersion, 'TLSv1.3')
  assert.equal(seen[0]!.ecdhCurve, 'X25519MLKEM768')
  assert.equal(seen[0]!.rejectUnauthorized, true)
})

test('fetch preserves SDK method, headers, body and safe redirects', async () => {
  const agent = new MockAgent()
  agent.disableNetConnect()
  const request = createTransportFetch(agent)
  agent.get('https://docs.example').intercept({ path: '/first', method: 'POST', body: 'fixture', headers: { 'x-fixture': 'synthetic' } }).reply(307, '', { headers: { location: '/next' } })
  agent.get('https://docs.example').intercept({ path: '/next', method: 'POST', body: 'fixture', headers: { 'x-fixture': 'synthetic' } }).reply(200, 'ok')
  const response = await request('https://docs.example/first', { method: 'POST', headers: { 'x-fixture': 'synthetic' }, body: 'fixture' })
  assert.equal(await response.text(), 'ok')
  agent.assertNoPendingInterceptors()
  await agent.close()
})

test('HTTPS downgrades are blocked before HTTP dispatch, including after HTTP upgrades', async () => {
  for (const initial of ['https://docs.example/start', 'http://localhost/start']) {
    const agent = new MockAgent()
    agent.disableNetConnect()
    const request = createTransportFetch(agent)
    if (initial.startsWith('http:')) {
      agent.get('http://localhost').intercept({ path: '/start' }).reply(302, '', { headers: { location: 'https://docs.example/start' } })
    }
    agent.get('https://docs.example').intercept({ path: '/start' }).reply(302, '', { headers: { location: 'http://localhost/downgrade' } })
    agent.get('http://localhost').intercept({ path: '/downgrade' }).reply(200, 'must not dispatch')
    await assert.rejects(request(initial), error => String((error as Error).cause).includes('plaintext HTTP'))
    assert.equal(agent.pendingInterceptors().length, 1)
    assert.equal(agent.pendingInterceptors()[0]!.path, '/downgrade')
    await agent.close()
  }
})

test('cross-origin redirects retain Fetch method rewriting and credential stripping', async () => {
  const agent = new MockAgent()
  agent.disableNetConnect()
  const request = createTransportFetch(agent)
  agent.get('https://docs.example').intercept({ path: '/submit', method: 'POST', body: 'fixture', headers: { authorization: 'Bearer synthetic-token' } }).reply(303, '', { headers: { location: 'https://other.example/result' } })
  agent.get('https://other.example').intercept({ path: '/result', method: 'GET' }).reply((options) => {
    const headers = new Headers(options.headers as [string, string][])
    assert.equal(headers.has('authorization'), false)
    assert.equal(options.body, null)
    return { statusCode: 200, data: 'redirected' }
  })
  assert.equal(await (await request('https://docs.example/submit', { method: 'POST', body: 'fixture', headers: { authorization: 'Bearer synthetic-token' } })).text(), 'redirected')
  agent.assertNoPendingInterceptors()
  await agent.close()
})

test('explicit initial HTTP, aborts and redirect:error keep Fetch behavior', async () => {
  const agent = new MockAgent()
  agent.disableNetConnect()
  const request = createTransportFetch(agent)
  agent.get('http://localhost').intercept({ path: '/mcp' }).reply(200, 'local')
  assert.equal(await (await request('http://localhost/mcp')).text(), 'local')
  agent.get('https://docs.example').intercept({ path: '/redirect' }).reply(302, '', { headers: { location: '/unused' } })
  await assert.rejects(request('https://docs.example/redirect', { redirect: 'error' }))
  await assert.rejects(request('https://docs.example/aborted', { signal: AbortSignal.abort() }), { name: 'AbortError' })
  agent.assertNoPendingInterceptors()
  await agent.close()
})

test('MCP SDK keeps JSON-RPC, protocol and session headers through the injected transport', async () => {
  const agent = new MockAgent()
  agent.disableNetConnect()
  const pool = agent.get('https://mcp.example')
  const messages: Record<string, unknown>[] = []
  pool.intercept({ path: '/mcp', method: 'POST' }).reply((options) => {
    const message = JSON.parse(options.body as string)
    messages.push(message)
    return {
      statusCode: 200,
      data: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }),
      responseOptions: { headers: { 'content-type': 'application/json', 'mcp-session-id': 'synthetic-session' } },
    }
  })
  pool.intercept({ path: '/mcp', method: 'POST', headers: { 'mcp-session-id': 'synthetic-session' } }).reply(202, '')
  pool.intercept({ path: '/mcp', method: 'POST', headers: { 'mcp-session-id': 'synthetic-session' } }).reply((options) => {
    const message = JSON.parse(options.body as string)
    messages.push(message)
    return { statusCode: 200, data: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }), responseOptions: { headers: { 'content-type': 'application/json' } } }
  })
  pool.intercept({ path: '/mcp', method: 'DELETE', headers: { 'mcp-session-id': 'synthetic-session' } }).reply(200, '')
  const client = await createMCPClient({ transport: { type: 'http', url: 'https://mcp.example/mcp', fetch: createTransportFetch(agent) } })
  assert.deepEqual(await client.tools(), {})
  await client.close()
  assert.equal(messages[0]!.method, 'initialize')
  assert.equal(messages[1]!.method, 'tools/list')
  agent.assertNoPendingInterceptors()
  await agent.close()
})

test('Gateway SDK uses explicit synthetic auth and the injected transport', async () => {
  const agent = new MockAgent()
  agent.disableNetConnect()
  agent.get('https://ai-gateway.vercel.sh').intercept({ path: '/v4/ai/language-model', method: 'POST', headers: { authorization: 'Bearer synthetic-fixture-key' } }).reply(400, { error: { message: 'synthetic gateway response' } })
  // Pass both auth and an in-memory transport before constructing the provider.
  const gateway = createGateway({ apiKey: 'synthetic-fixture-key', fetch: createTransportFetch(agent) })
  await assert.rejects(gateway('google/gemini-3-flash').doGenerate({ prompt: [] }))
  agent.assertNoPendingInterceptors()
  await agent.close()
})
