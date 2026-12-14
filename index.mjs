import { createHash, randomBytes, randomUUID } from 'node:crypto';

const protocolVersion = '2025-06-18';
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isName = value => typeof value === 'string' && namePattern.test(value);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = token => createHash('sha256').update(token).digest('hex');

function checkConfig(config) {
  if (!isObject(config) || config.version !== 1 || !isName(config.scope) ||
      Object.keys(config).some(key => !['version', 'scope', 'tools', 'ttlSeconds'].includes(key))) {
    throw new TypeError('invalid scoped config');
  }
  const ttlSeconds = Object.hasOwn(config, 'ttlSeconds') ? config.ttlSeconds : 14400;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86400 ||
      !Array.isArray(config.tools) || config.tools.length > 128 ||
      !Array.from(config.tools).every(isName) || new Set(config.tools).size !== config.tools.length) {
    throw new TypeError('invalid tools or ttlSeconds');
  }
  return { scope: config.scope, tools: new Set(config.tools), ttlSeconds };
}

const result = (id, value) => ({ status: 200, body: { jsonrpc: '2.0', id, result: value } });
const error = (status, id, message, code = -32001) =>
  ({ status, body: { jsonrpc: '2.0', id, error: { code, message } } });

function initialize(id, routed) {
  return result(id, {
    protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: routed ? 'mcp-route-core' : 'mcp-shared-route (no route)', version: '0.2.0' }
  });
}

// The host authenticates owners and mounts one fixed transport for this scope.
// Only handle() crosses the client boundary. Lease lookup never takes client metadata.
export function createGateway(config, { lookupLease, callTool, now = Date.now }) {
  const { scope, tools, ttlSeconds } = checkConfig(config);
  if (![lookupLease, callTool, now].every(fn => typeof fn === 'function')) {
    throw new TypeError('server adapters required');
  }
  const routes = new Map(); // SHA-256(bearer) -> route, including its MCP session bindings.

  function time() {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('clock unavailable');
    return value;
  }

  function liveLease(owner, at) {
    try {
      const lease = lookupLease(owner, scope);
      if (lease?.running === true && lease.owner === owner && lease.scope === scope &&
          isName(lease.id) && typeof lease.instance === 'string' &&
          /^[^@\s]+@[0-9a-f]{16}$/.test(lease.instance) &&
          Number.isSafeInteger(lease.expiresAtMs) && lease.expiresAtMs > at) return lease;
    } catch { /* An unavailable authority cannot approve a grant or a call. */ }
    return null;
  }

  function matches(route, lease) {
    return lease && lease.id === route.leaseId && lease.instance === route.instance;
  }

  function expire(at) {
    for (const [key, route] of routes) {
      if (route.expiresAtMs <= at) routes.delete(key);
    }
  }

  function attach(owner) {
    if (!isName(owner)) throw new TypeError('invalid authenticated owner');

    function grant() {
      const at = time();
      expire(at);
      const lease = liveLease(owner, at);
      if (!lease) throw new Error('lease-not-owned');
      const token = randomBytes(32).toString('base64url');
      const routeId = randomUUID();
      const expiresAtMs = Math.min(at + ttlSeconds * 1000, lease.expiresAtMs);
      for (const [key, route] of routes) {
        if (route.owner === owner && route.instance === lease.instance) routes.delete(key);
      }
      routes.set(digest(token), {
        owner, routeId, instance: lease.instance, leaseId: lease.id, expiresAtMs, sessions: new Map()
      });
      const header = 'Bearer ' + token;
      return { routeId, expiresAtMs, authorization: header };
    }

    function revoke(routeId) {
      for (const [key, route] of routes) {
        if (route.owner === owner && route.routeId === routeId) return routes.delete(key);
      }
      return false;
    }

    function status() {
      const at = time();
      expire(at);
      const snapshot = [];
      const lease = liveLease(owner, at);
      for (const route of routes.values()) {
        if (route.owner === owner && matches(route, lease)) {
          snapshot.push({ routeId: route.routeId, instance: route.instance,
            expiresAtMs: Math.min(route.expiresAtMs, lease.expiresAtMs) });
        }
      }
      return { version: 1, scope, owner, routes: snapshot };
    }

    async function handle({ authorization, sessionId, json }) {
      let route;
      if (authorization !== undefined) {
        if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) {
          return error(401, null, 'invalid-route');
        }
        const key = digest(authorization.slice(7));
        const at = time();
        expire(at);
        route = routes.get(key);
        if (!route) return error(401, null, 'unknown-or-expired-route');
        if (route.owner !== owner) return error(403, null, 'cross-owner-route');
        if (!matches(route, liveLease(owner, at))) {
          routes.delete(key);
          return error(403, null, 'lease-not-owned');
        }
      }

      if (typeof json !== 'string' || Buffer.byteLength(json) > 65536) return error(413, null, 'invalid-body-size');
      let msg;
      try { msg = JSON.parse(json); } catch { return error(400, null, 'invalid-json', -32700); }
      if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
          (Object.hasOwn(msg, 'id') && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id))) {
        return error(400, null, 'invalid-request', -32600);
      }
      const { method, id, params } = msg;
      if (route && method !== 'initialize' && !route.sessions.has(sessionId)) {
        return error(403, id ?? null, 'session-not-bound');
      }
      if (method === 'initialize' && sessionId !== undefined) return error(400, id ?? null, 'initialize-with-session');
      if (id === undefined) {
        if (route && method === 'notifications/initialized') route.sessions.set(sessionId, true);
        return { status: 202 };
      }
      if (method === 'initialize') {
        const response = initialize(id, Boolean(route));
        if (route) {
          response.sessionId = randomUUID();
          route.sessions.set(response.sessionId, false);
        }
        return response;
      }
      if (method === 'ping') return result(id, {});
      if (route && !route.sessions.get(sessionId)) return error(400, id, 'handshake-incomplete');
      if (method === 'tools/list') {
        return result(id, { tools: Array.from(route ? tools : [], name => ({ name, inputSchema: { type: 'object' } })) });
      }
      if (!route && ['tools/call', 'resources/read', 'resources/list', 'prompts/get'].includes(method)) {
        return error(200, id, 'missing-route');
      }
      if (method !== 'tools/call') return error(200, id, 'method-not-found', -32601);
      if (!tools.has(params?.name)) return error(403, id, 'tool-not-granted');
      const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
      if (!isObject(args)) return error(400, id, 'invalid-arguments', -32602);
      if ((Object.hasOwn(args, 'unity_instance') && args.unity_instance !== route.instance) ||
          (params.name === 'set_active_instance' && args.instance !== route.instance)) {
        return error(403, id, 'instance-mismatch');
      }
      try {
        const value = await callTool({ scope, instance: route.instance, leaseId: route.leaseId,
          owner, sessionId, name: params.name, arguments: { ...args, unity_instance: route.instance } });
        return result(id, value);
      } catch {
        return error(502, id, 'upstream-error');
      }
    }
    return Object.freeze({ control: Object.freeze({ grant, revoke }), handle, status });
  }
  return Object.freeze({ attach });
}
