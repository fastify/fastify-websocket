'use strict'

const { ServerResponse, validateHeaderName, validateHeaderValue } = require('node:http')
const { PassThrough } = require('node:stream')
const { randomBytes } = require('node:crypto')
const fp = require('fastify-plugin')
const WebSocket = require('ws')
const Duplexify = require('duplexify')

const kWs = Symbol('ws-socket')
const kWsHead = Symbol('ws-head')
const kWsHeaders = Symbol('ws-headers')
const statusCodeReg = /HTTP\/1.1 (\d+)/u

function getUpgradeHeaders (reply) {
  const entries = Object.entries(reply.getHeaders())
  if (entries.length === 0) {
    return null
  }

  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]
    validateHeaderName(key)
    validateHeaderValue(key, value)
  }

  return entries
}

function fastifyWebsocket (fastify, opts, next) {
  fastify.decorateRequest('ws', null)

  let errorHandler = defaultErrorHandler
  if (opts.errorHandler) {
    if (typeof opts.errorHandler !== 'function') {
      return next(new Error('invalid errorHandler function'))
    }

    errorHandler = opts.errorHandler
  }

  let preClose = defaultPreClose
  if (opts?.preClose) {
    if (typeof opts.preClose !== 'function') {
      return next(new Error('invalid preClose function'))
    }

    preClose = opts.preClose
  }

  if (opts.options?.noServer) {
    return next(new Error("fastify-websocket doesn't support the ws noServer option. If you want to create a websocket server detatched from fastify, use the ws library directly."))
  }

  const wssOptions = Object.assign({ noServer: true }, opts.options)

  if (wssOptions.path) {
    fastify.log.warn('ws server path option shouldn\'t be provided, use a route instead')
  }

  // We always handle upgrading ourselves in this library so that we can dispatch through the fastify stack before actually upgrading
  // For this reason, we run the WebSocket.Server in noServer mode, and prevent the user from passing in a http.Server instance for it to attach to.
  // Usually, we listen to the upgrade event of the `fastify.server`, but we do still support this server option by just listening to upgrades on it if passed.
  const websocketListenServer = wssOptions.server || fastify.server
  delete wssOptions.server

  const wss = new WebSocket.Server(wssOptions)
  wss.on('headers', (headers, rawRequest) => {
    const upgradeHeaders = rawRequest[kWsHeaders]
    if (!upgradeHeaders) {
      return
    }
    delete rawRequest[kWsHeaders]

    const existingHeaders = new Set()
    for (let i = 1; i < headers.length; i++) {
      const colonIdx = headers[i].indexOf(':')
      existingHeaders.add(headers[i].slice(0, colonIdx).toLowerCase())
    }

    for (let i = 0; i < upgradeHeaders.length; i++) {
      const [key, value] = upgradeHeaders[i]
      if (existingHeaders.has(key.toLowerCase())) {
        continue
      }

      if (Array.isArray(value)) {
        for (let j = 0; j < value.length; j++) {
          headers.push(`${key}: ${value[j]}`)
        }
      } else {
        headers.push(`${key}: ${value}`)
      }
    }
  })
  fastify.decorate('websocketServer', wss)

  // TODO: place upgrade context as options
  async function injectWS (path = '/', upgradeContext = {}, options = {}) {
    const server2Client = new PassThrough()
    const client2Server = new PassThrough()

    const serverStream = new Duplexify(server2Client, client2Server)
    const clientStream = new Duplexify(client2Server, server2Client)

    const ws = new WebSocket(null, undefined, { isServer: false })
    const head = Buffer.from([])

    let resolve, reject
    const promise = new Promise((_resolve, _reject) => { resolve = _resolve; reject = _reject })

    typeof options.onInit === 'function' && options.onInit(ws)

    ws.on('open', () => {
      typeof options.onOpen === 'function' && options.onOpen(ws)
      clientStream.removeListener('data', onData)
      resolve(ws)
    })

    const onData = (chunk) => {
      if (chunk.toString().includes('HTTP/1.1 101 Switching Protocols')) {
        ws._isServer = false
        ws.setSocket(clientStream, head, { maxPayload: 0 })
      } else {
        clientStream.removeListener('data', onData)
        const statusCode = Number(statusCodeReg.exec(chunk.toString())[1])
        reject(new Error('Unexpected server response: ' + statusCode))
      }
    }

    clientStream.on('data', onData)

    const req = {
      ...upgradeContext,
      method: 'GET',
      headers: {
        ...upgradeContext.headers,
        connection: 'upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64')
      },
      httpVersion: '1.1',
      url: path,
      [kWs]: serverStream,
      [kWsHead]: head
    }

    websocketListenServer.emit('upgrade', req, req[kWs], req[kWsHead])

    return promise
  }

  fastify.decorate('injectWS', injectWS)

  function onUpgrade (rawRequest, socket, head) {
    // Node removes its socket error listener before emitting 'upgrade'. Keep
    // the socket guarded while Fastify runs hooks and routes the request.
    socket.on('error', onUpgradeSocketError)

    // Save a reference to the socket and then dispatch the request through the normal fastify router so that it will invoke hooks and then eventually a route handler that might upgrade the socket.
    rawRequest[kWs] = socket
    rawRequest[kWsHead] = head
    const rawResponse = new ServerResponse(rawRequest)
    try {
      rawResponse.assignSocket(socket)
      fastify.routing(rawRequest, rawResponse)
    } catch (err) {
      fastify.log.warn({ err }, 'websocket upgrade failed')
    }
  }
  websocketListenServer.on('upgrade', onUpgrade)

  const handleUpgrade = (rawRequest, callback) => {
    // `ws` installs its own socket error listener synchronously in
    // handleUpgrade, so it is safe to hand error ownership over here.
    rawRequest[kWs].removeListener('error', onUpgradeSocketError)
    wss.handleUpgrade(rawRequest, rawRequest[kWs], rawRequest[kWsHead], (socket) => {
      wss.emit('connection', socket, rawRequest)

      callback(socket)
    })
  }

  function onUpgradeSocketError () {
    this.destroy()
  }

  fastify.addHook('onRequest', (request, _reply, done) => { // this adds req.ws to the Request object
    if (request.raw[kWs]) {
      request.ws = true
    } else {
      request.ws = false
    }
    done()
  })

  fastify.addHook('onResponse', (request, _reply, done) => {
    if (request.ws) {
      request.raw[kWs].destroy()
    }
    done()
  })

  fastify.addHook('onRoute', routeOptions => {
    let isWebsocketRoute = false
    let wsHandler = routeOptions.wsHandler
    let handler = routeOptions.handler

    if (routeOptions.websocket || routeOptions.wsHandler) {
      // `method` can also be an array, e.g. ['GET', 'HEAD']
      const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method]
      if (methods.every(method => method === 'HEAD')) {
        // A HEAD request can't be upgraded. This also covers the HEAD route that fastify adds for a GET route,
        // where `handler` is still the websocket handler.
        if (routeOptions.websocket) {
          routeOptions.handler = function (_, reply) {
            reply.code(404).send()
          }
        }
        return
      } else if (methods.some(method => method !== 'GET' && method !== 'HEAD')) {
        throw new Error('websocket handler can only be declared in GET method')
      }

      isWebsocketRoute = true

      if (routeOptions.websocket) {
        if (!routeOptions.schema) {
          routeOptions.schema = {}
        }
        routeOptions.schema.hide = true

        wsHandler = routeOptions.handler
        handler = function (_, reply) {
          reply.code(404).send()
        }
      }

      if (typeof wsHandler !== 'function') {
        throw new TypeError('invalid wsHandler function')
      }
    }

    // we always override the route handler so we can close websocket connections to routes to handlers that don't support websocket connections
    // This is not an arrow function to fetch the encapsulated this
    routeOptions.handler = function (request, reply) {
      // within the route handler, we check if there has been a connection upgrade by looking at request.raw[kWs]. we need to dispatch the normal HTTP handler if not, and hijack to dispatch the websocket handler if so
      if (request.raw[kWs]) {
        const upgradeHeaders = getUpgradeHeaders(reply)
        if (upgradeHeaders) {
          request.raw[kWsHeaders] = upgradeHeaders
        }
        reply.hijack()
        handleUpgrade(request.raw, socket => {
          // Errors emitted on the established socket (e.g. an unclean client
          // disconnect) are routed through the errorHandler so applications
          // can classify them, and so the socket always has an 'error'
          // listener attached.
          socket.on('error', (error) => {
            errorHandler.call(this, error, socket, request, reply)
          })

          let result
          try {
            if (isWebsocketRoute) {
              result = wsHandler.call(this, socket, request)
            } else {
              result = noHandle.call(this, socket, request)
            }
          } catch (err) {
            return errorHandler.call(this, err, socket, request, reply)
          }

          if (result && typeof result.catch === 'function') {
            result.catch(err => errorHandler.call(this, err, socket, request, reply))
          }
        })
      } else {
        return handler.call(this, request, reply)
      }
    }
  })

  // Always remove the upgrade listener, even with a custom preClose, as it
  // can't be reached from outside the plugin.
  fastify.addHook('preClose', function removeUpgradeListener (done) {
    websocketListenServer.removeListener('upgrade', onUpgrade)
    done()
  })
  fastify.addHook('preClose', preClose)

  function defaultPreClose (done) {
    const server = this.websocketServer
    if (server.clients) {
      for (const client of server.clients) {
        client.close()
      }
    }

    server.close(done)

    done()
  }

  function noHandle (socket, rawRequest) {
    this.log.info({ path: rawRequest.url }, 'closed incoming websocket connection for path with no websocket handler')
    socket.close()
  }

  function defaultErrorHandler (error, socket, request) {
    request.log.error(error)
    socket.terminate()
  }

  next()
}

module.exports = fp(fastifyWebsocket, {
  fastify: '5.x',
  name: '@fastify/websocket'
})
module.exports.default = fastifyWebsocket
module.exports.fastifyWebsocket = fastifyWebsocket
