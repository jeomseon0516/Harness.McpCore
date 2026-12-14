import assert from 'node:assert/strict';
import test from 'node:test';
import { createGateway } from '@jeomseon/mcp-route-core';
import configSchema from '@jeomseon/mcp-route-core/config.schema.json' with { type: 'json' };
import statusSchema from '@jeomseon/mcp-route-core/status.schema.json' with { type: 'json' };

const alpha = 'Alpha@aaaaaaaaaaaaaaaa';
const beta = 'Beta@bbbbbbbbbbbbbbbb';
const config = { version: 1, scope: 'fixture', tools: ['inspect', 'set_active_instance'] };
const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'consumer', version: '1' } };

function fixture(settings = config) {
  let clock = 100000;
  const leases = new Map();
  for (const [owner, instance] of [['alice', alpha], ['bob', beta]]) {
    leases.set(owner, { scope: settings.scope, owner, id: owner + '-lease', instance,
      running: true, expiresAtMs: clock + 86400000 });
  }
  const calls = [];
  const upstreams = new Map([
    [alpha, () => ({ content: [{ type: 'text', text: alpha }] })],
    [beta, () => ({ content: [{ type: 'text', text: beta }] })]
  ]);
  const gateway = createGateway(settings, {
    now: () => clock,
    lookupLease: owner => leases.get(owner),
    callTool: request => {
      calls.push(request);
      return upstreams.get(request.instance)();
    }
  });
  return { leases, calls, upstreams, attach: gateway.attach, advance: ms => { clock += ms; } };
}

function rpc(handle, method, params, headers = {}, notification = false) {
  const message = { jsonrpc: '2.0', method, params };
  if (!notification) message.id = 1;
  return handle({ ...headers, json: JSON.stringify(message) });
}

async function connect(peer, grant) {
  const headers = { authorization: grant.authorization };
  const reply = await rpc(peer.handle, 'initialize', init, headers);
  assert.equal(reply.body.result.protocolVersion, init.protocolVersion);
  assert.ok(reply.sessionId);
  headers.sessionId = reply.sessionId;
  assert.equal((await rpc(peer.handle, 'notifications/initialized', {}, headers, true)).status, 202);
  return headers;
}

const inspect = (peer, headers, args = {}) =>
  rpc(peer.handle, 'tools/call', { name: 'inspect', arguments: args }, headers);

test('connect without a grant; two authorized owners call their targets; revoke isolates A', async () => {
  const { attach, calls } = fixture();
  const a = attach('alice'), b = attach('bob');
  const hello = await rpc(a.handle, 'initialize', init);
  assert.equal(hello.body.result.serverInfo.name, 'mcp-shared-route (no route)');
  assert.equal(hello.sessionId, undefined);
  assert.deepEqual((await rpc(a.handle, 'tools/list', {})).body.result.tools, []);
  assert.equal((await inspect(a, {})).body.error.message, 'missing-route');
  assert.equal((await rpc(a.handle, 'grant', { owner: 'alice' })).body.error.code, -32601);
  const grantA = a.control.grant(), grantB = b.control.grant();
  const ha = await connect(a, grantA), hb = await connect(b, grantB);
  assert.equal((await inspect(a, ha)).body.result.content[0].text, alpha);
  assert.equal((await inspect(b, hb)).body.result.content[0].text, beta);
  assert.deepEqual(calls.map(x => [x.owner, x.instance, x.arguments.unity_instance]),
    [['alice', alpha, alpha], ['bob', beta, beta]]);
  const status = a.status();
  assert.deepEqual(Object.keys(status).sort(), statusSchema.required.toSorted());
  assert.deepEqual(Object.keys(status.routes[0]).sort(), statusSchema.properties.routes.items.required.toSorted());
  assert.deepEqual(status, { version: 1, scope: 'fixture', owner: 'alice', routes: [
    { routeId: grantA.routeId, instance: alpha, expiresAtMs: grantA.expiresAtMs }
  ] });
  assert.equal(b.control.revoke(grantA.routeId), false);
  for (const [peer, headers] of [[a, { ...ha, sessionId: hb.sessionId }], [b, { ...hb, sessionId: ha.sessionId }],
    [b, ha], [a, hb]]) assert.equal((await inspect(peer, headers)).status, 403);
  assert.equal((await inspect(a, ha, { unity_instance: beta })).status, 403);
  assert.equal((await rpc(a.handle, 'tools/call', { name: 'set_active_instance', arguments: { instance: beta } }, ha)).status, 403);
  assert.equal((await rpc(a.handle, 'tools/call', { name: 'other' }, ha)).status, 403);
  assert.equal(a.control.revoke(grantA.routeId), true);
  assert.equal(a.control.revoke(grantA.routeId), false);
  assert.equal((await inspect(a, ha)).status, 401);
  assert.equal(calls.length, 2);
  assert.equal((await inspect(b, hb)).body.result.content[0].text, beta);
  assert.deepEqual(a.status().routes, []);
});

test('server authority checks owner, scope, instance, lease identity and liveness', async () => {
  for (const changed of [{ owner: 'bob' }, { running: false }, { scope: 'elsewhere' },
    { expiresAtMs: 100000 }, { instance: 'invalid' }, { id: '' }]) {
    const { attach, leases } = fixture();
    Object.assign(leases.get('alice'), changed);
    assert.throws(() => attach('alice').control.grant(), /lease-not-owned/);
  }
  for (const changed of [{ owner: 'bob' }, { scope: 'elsewhere' }, { running: false }, { id: 'replacement' },
    { instance: beta }, { expiresAtMs: 100000 }]) {
    const { attach, leases, calls } = fixture();
    const a = attach('alice'), h = await connect(a, a.control.grant());
    Object.assign(leases.get('alice'), changed);
    assert.equal((await inspect(a, h)).status, 403);
    assert.deepEqual(a.status().routes, []);
    assert.equal(calls.length, 0);
  }
  let unavailable = false;
  const a = createGateway(config, {
    lookupLease() {
      if (unavailable) throw Error('private adapter details');
      return { owner: 'alice', scope: 'fixture', id: 'one', instance: alpha, running: true, expiresAtMs: Date.now() + 60000 };
    },
    callTool() { assert.fail('unavailable lease must never dispatch'); }
  }).attach('alice');
  const h = await connect(a, a.control.grant());
  unavailable = true;
  assert.equal((await inspect(a, h)).status, 403);
  assert.throws(() => a.control.grant(), /lease-not-owned/);
});

test('scope boundary, wrong bearer, expiry, re-grant and revoked session reuse', async () => {
  const { attach, calls, advance } = fixture({ ...config, ttlSeconds: 30 });
  const a = attach('alice'), old = a.control.grant(), h = await connect(a, old);
  const other = fixture({ ...config, scope: 'second' }).attach('alice');
  assert.equal((await inspect(other, h)).status, 401);
  for (const authorization of ['', 'Basic invalid', 'Bearer ' + 'x'.repeat(43)]) {
    assert.equal((await inspect(a, { ...h, authorization })).status, 401);
  }
  const next = a.control.grant();
  assert.equal((await inspect(a, h)).status, 401);
  assert.equal((await inspect(a, { ...h, authorization: next.authorization })).status, 403);
  const live = await connect(a, next);
  advance(29999);
  assert.equal((await inspect(a, live)).status, 200);
  advance(1);
  assert.equal((await inspect(a, live)).status, 401);
  assert.deepEqual(a.status().routes, []);
  assert.equal(calls.length, 1);
});

test('MCP handshake, scoped discovery, control-plane exclusion and malformed envelopes', async () => {
  const { attach, calls } = fixture(), a = attach('alice');
  const { authorization } = a.control.grant();
  const initReply = await rpc(a.handle, 'initialize', init, { authorization });
  const headers = { authorization, sessionId: initReply.sessionId };
  assert.equal((await inspect(a, headers)).body.error.message, 'handshake-incomplete');
  assert.equal((await rpc(a.handle, 'initialize', init, headers)).status, 400);
  await rpc(a.handle, 'notifications/initialized', {}, headers, true);
  assert.deepEqual((await rpc(a.handle, 'tools/list', {}, headers)).body.result.tools.map(t => t.name), config.tools);
  assert.equal((await inspect(a, headers, [])).status, 400);
  for (const method of ['grant', 'revoke', 'status']) assert.equal((await rpc(a.handle, method, {}, headers)).body.error.code, -32601);
  for (const json of ['[]', '{}', 'null', '{']) assert.equal((await a.handle({ ...headers, json })).status, 400);
  assert.equal((await a.handle({ json: 'x'.repeat(65537) })).status, 413);
  assert.equal(calls.length, 0);
});

test('server-selected upstream failure does not reroute or expose adapter details', async () => {
  const { attach, upstreams, calls } = fixture();
  const a = attach('alice'), b = attach('bob');
  const ha = await connect(a, a.control.grant()), hb = await connect(b, b.control.grant());
  upstreams.delete(alpha);
  const reply = await inspect(a, ha);
  assert.equal(reply.status, 502);
  assert.equal(reply.body.error.message, 'upstream-error');
  assert.deepEqual(calls.map(x => x.instance), [alpha]);
  assert.equal((await inspect(b, hb)).body.result.content[0].text, beta);
});

test('scoped configuration is validated, copied and defaults to the Harness 4 hour TTL', async () => {
  for (const patch of [{ version: 2 }, { scope: '../fixture' }, { tools: ['dup', 'dup'] },
    { tools: ['bad name'] }, { ttlSeconds: 29 }, { ttlSeconds: null }, { ttlSeconds: 86401 },
    { upstream: 'arbitrary' }, { shell: 'arbitrary' }]) assert.throws(() => fixture({ ...config, ...patch }), TypeError);
  const settings = { ...config, tools: ['inspect'] };
  const { attach } = fixture(settings);
  settings.tools.push('late');
  const a = attach('alice'), grant = a.control.grant();
  assert.equal(grant.expiresAtMs, 100000 + configSchema.properties.ttlSeconds.default * 1000);
  const h = await connect(a, grant);
  assert.equal((await rpc(a.handle, 'tools/call', { name: 'late' }, h)).status, 403);
});
