'use strict'

const http = require('node:http')
const net = require('node:net')
const { test } = require('node:test')
const Fastify = require('fastify')
const fastifyWebsocket = require('..')

const supportsShouldUpgradeCallback = typeof http.createServer().shouldUpgradeCallback === 'function'

const body = JSON.stringify({ hello: 'world' })

// The request curl --http2 and the JDK HttpClient send on a plain http URL.
const h2cUpgradePost =
  'POST /echo HTTP/1.1\r\n' +
  'Host: localhost\r\n' +
  'Connection: Upgrade, HTTP2-Settings\r\n' +
  'Upgrade: h2c\r\n' +
  'HTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\n' +
  'Content-Type: application/json\r\n' +
  `Content-Length: ${Buffer.byteLength(body)}\r\n` +
  '\r\n' +
  body

function sendRaw (port, request) {
  return new Promise((resolve, reject) => {
    let response = ''
    const client = net.connect(port, '127.0.0.1', () => {
      client.end(request)
    })
    client.setEncoding('utf8')
    client.on('data', (chunk) => { response += chunk })
    client.on('error', reject)
    client.on('close', () => resolve(response))
  })
}

async function buildServer (t, opts) {
  const fastify = Fastify(opts)
  t.after(() => fastify.close())

  await fastify.register(fastifyWebsocket)

  fastify.get('/ws', { websocket: true }, (socket) => {
    socket.close()
  })
  fastify.post('/echo', (request, reply) => {
    reply.code(202).send(request.body)
  })

  return fastify
}

test('Should serve a non-websocket upgrade request as a normal request, with its body', { skip: !supportsShouldUpgradeCallback }, async (t) => {
  t.plan(2)

  const fastify = await buildServer(t)
  // A single address: with `localhost`, Fastify may listen on a secondary
  // server for the other address family, whose upgrades it forwards.
  await fastify.listen({ port: 0, host: '127.0.0.1' })

  const response = await sendRaw(fastify.server.address().port, h2cUpgradePost)

  t.assert.match(response, /^HTTP\/1\.1 202 Accepted\r\n/)
  t.assert.ok(response.endsWith(body))
})

test('Should decline only the upgrades the plugin cannot perform in shouldUpgradeCallback', async (t) => {
  t.plan(5)

  function defaultShouldUpgradeCallback () {
    return this.listenerCount('upgrade') > 0
  }

  const fastify = await buildServer(t, {
    serverFactory: (handler) => {
      const server = http.createServer(handler)
      // What Node.js >= 22.21.0 and >= 24.9.0 set by default.
      server.shouldUpgradeCallback = defaultShouldUpgradeCallback
      return server
    }
  })
  await fastify.ready()

  const server = fastify.server
  t.assert.strictEqual(server.shouldUpgradeCallback({ headers: { upgrade: 'h2c' } }), false)
  t.assert.strictEqual(server.shouldUpgradeCallback({ headers: { upgrade: 'WebSocket' } }), true)

  const otherUpgradeListener = () => {}
  server.on('upgrade', otherUpgradeListener)
  t.assert.strictEqual(server.shouldUpgradeCallback({ headers: { upgrade: 'h2c' } }), true)
  server.removeListener('upgrade', otherUpgradeListener)
  t.assert.strictEqual(server.shouldUpgradeCallback({ headers: { upgrade: 'h2c' } }), false)

  await fastify.close()
  t.assert.strictEqual(server.shouldUpgradeCallback, defaultShouldUpgradeCallback)
})

test('Should not set shouldUpgradeCallback on a server that does not support it', async (t) => {
  t.plan(1)

  const fastify = await buildServer(t, {
    serverFactory: (handler) => {
      const server = http.createServer(handler)
      delete server.shouldUpgradeCallback
      return server
    }
  })
  await fastify.ready()

  t.assert.strictEqual(fastify.server.shouldUpgradeCallback, undefined)
})

test('Should answer 400 to a non-websocket upgrade request that reaches the plugin', async (t) => {
  t.plan(3)

  const fastify = await buildServer(t)
  fastify.addHook('preHandler', async () => {
    t.assert.fail('the request must not be routed')
  })
  await fastify.listen({ port: 0, host: '127.0.0.1' })

  // Accept every upgrade, as Node.js versions without shouldUpgradeCallback do.
  fastify.server.shouldUpgradeCallback = () => true

  const response = await sendRaw(fastify.server.address().port, h2cUpgradePost)

  t.assert.match(response, /^HTTP\/1\.1 400 Bad Request\r\n/)
  t.assert.match(response, /\r\nConnection: close\r\n/)
  t.assert.ok(response.endsWith('Unsupported Upgrade protocol'))
})

test('Should leave a non-websocket upgrade request to another upgrade listener', async (t) => {
  t.plan(1)

  const fastify = await buildServer(t)
  await fastify.listen({ port: 0, host: '127.0.0.1' })

  fastify.server.shouldUpgradeCallback = () => true
  fastify.server.on('upgrade', (rawRequest, socket) => {
    socket.end('HTTP/1.1 418 I\'m a Teapot\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })

  const response = await sendRaw(fastify.server.address().port, h2cUpgradePost)

  t.assert.strictEqual(response, 'HTTP/1.1 418 I\'m a Teapot\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
})
