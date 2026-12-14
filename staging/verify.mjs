import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createStagingV1 } from '@jeomseon/mcp-route-core/staging/v1';

const installed = realpathSync(fileURLToPath(import.meta.resolve('@jeomseon/mcp-route-core/staging/v1')));
assert.equal(installed, realpathSync('.') + '/node_modules/@jeomseon/mcp-route-core/adapter-v1.mjs');

// Synthetic server-side scheduler: only its assigned principal can acquire its
// project. Each acquisition has a fresh generation. No record comes from MCP.
function deploy() {
  const scope = 'mac-staging', upstream = 'http://127.0.0.1';
  const records = new Map(), calls = [];
  let clock = 100000;
  let transform = x => x;
  const bindings = ['A', 'B'].map((owner, i) => ({
    owner, principal: Object.freeze({}), project: '/fixture/' + owner,
    instance: owner + '@' + (i ? 'b' : 'a').repeat(16),
    inspect() { calls.push(owner); return { content: [{ type: 'text', text: 'fixed-' + owner }] }; }
  }));
  function acquire(principal, project, ttlMs = 120000) {
    const binding = bindings.find(x => x.principal === principal && x.project === project);
    assert.ok(binding, 'scheduler denied acquisition');
    const previous = records.get(project);
    if (previous?.expiresAtMs > clock) throw new Error('project already leased');
    records.set(project, {
      version: 1, scope, expiresAtMs: clock + ttlMs,
      lifecycle: { status: 'running', transport: 'http', http_url: upstream,
        owner_session: binding.owner, project_path: project, instance: binding.instance, lease_id: randomUUID() }
    });
  }
  const stage = createStagingV1({ version: 1, scope, upstream, bindings, ttlSeconds: 30 }, {
    now: () => clock,
    readLease(requested, project, owner) {
      const record = records.get(project);
      if (requested !== scope || record?.lifecycle.owner_session !== owner || record.expiresAtMs <= clock) return null;
      return transform(structuredClone(record));
    }
  });
  return { stage, bindings, acquire, calls, advance: ms => { clock += ms; },
    release: project => records.delete(project), inject: fn => { transform = fn; } };
}

function client(stage, principal) {
  const port = stage.connect(principal);
  let next = 0;
  return {
    port,
    async send(method, params = {}, access = {}, notify = false) {
      const requestId = ++next;
      const msg = { jsonrpc: '2.0', method, params };
      if (!notify) msg.id = requestId;
      const received = once(port, 'message', { signal: AbortSignal.timeout(2000) });
      port.postMessage({ ...access, requestId, json: JSON.stringify(msg) });
      const [reply] = await received;
      assert.equal(reply.requestId, requestId);
      return reply;
    }
  };
}
async function initialize(client, grant) {
  const access = { authorization: grant.authorization };
  const hello = await client.send('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'independent-staging', version: '1' } }, access);
  assert.equal(hello.status, 200);
  assert.equal(hello.body.result.serverInfo.version, '0.2.0');
  assert.ok(hello.sessionId);
  access.sessionId = hello.sessionId;
  assert.equal((await client.send('notifications/initialized', {}, access, true)).status, 202);
  assert.deepEqual((await client.send('tools/list', {}, access)).body.result.tools.map(x => x.name), ['inspect']);
  return access;
}
const inspect = (c, access, args = {}) => c.send('tools/call', { name: 'inspect', arguments: args }, access);

test('installed staging: scheduler grants, discovery, A/B isolation, revoke, same B session and expiry', async () => {
  const { stage, bindings: [a, b], acquire, calls, advance } = deploy();
  const A = client(stage, a.principal), B = client(stage, b.principal);
  try {
    assert.throws(() => stage.connect({}), /unauthorized/);
    assert.throws(() => acquire(a.principal, b.project), /denied/);
    assert.throws(() => stage.grant(a.principal), /lease-not-owned/);
    assert.equal((await A.send('initialize')).body.result.serverInfo.name, 'mcp-shared-route (no route)');
    assert.deepEqual((await A.send('tools/list')).body.result.tools, []);
    acquire(a.principal, a.project);
    acquire(b.principal, b.project);
    assert.throws(() => acquire(a.principal, a.project), /already leased/);
    const grantA = stage.grant(a.principal), grantB = stage.grant(b.principal);
    const ha = await initialize(A, grantA), hb = await initialize(B, grantB);
    assert.notEqual(ha.sessionId, hb.sessionId);
    assert.equal((await inspect(A, ha)).body.result.content[0].text, 'fixed-A');
    assert.equal((await inspect(B, hb)).body.result.content[0].text, 'fixed-B');
    assert.equal((await inspect(A, { ...ha, sessionId: hb.sessionId })).status, 403);
    assert.equal((await inspect(B, ha)).status, 403);
    assert.equal((await inspect(A, ha, { unity_instance: b.instance })).status, 403);
    assert.equal((await inspect(A, { ...ha, authorization: 'Bearer ' + 'x'.repeat(43) })).status, 401);
    assert.equal((await A.send('grant', { owner: b.owner }, ha)).body.error.code, -32601);
    assert.equal(stage.revoke(b.principal, grantA.routeId), false);
    assert.equal(stage.revoke(a.principal, grantA.routeId), true);
    assert.equal((await inspect(A, ha)).status, 401);
    assert.equal((await inspect(B, hb)).body.result.content[0].text, 'fixed-B');
    advance(30000);
    assert.equal((await inspect(B, hb)).status, 401);
    assert.deepEqual(calls, ['A', 'B', 'B']);
  } finally {
    const closed = [A.port, B.port].map(port => once(port, 'close'));
    stage.stop();
    await Promise.all(closed);
  }
  assert.throws(() => stage.grant(b.principal), /unauthorized/);
});

test('each dispatch rechecks current lease generation and rejects wrong server snapshot', async () => {
  const { stage, bindings: [a], acquire, release, inject, calls, advance } = deploy();
  const A = client(stage, a.principal);
  try {
    acquire(a.principal, a.project);
    const old = await initialize(A, stage.grant(a.principal));
    release(a.project);
    acquire(a.principal, a.project);
    assert.equal((await inspect(A, old)).status, 403);
    for (const patch of [{ owner_session: 'B' }, { project_path: '/fixture/B' },
      { instance: 'B@bbbbbbbbbbbbbbbb' }, { http_url: 'wrong' }, { transport: 'stdio' }, { status: 'stale' }]) {
      inject(x => x);
      const live = await initialize(A, stage.grant(a.principal));
      inject(x => ({ ...x, lifecycle: { ...x.lifecycle, ...patch } }));
      assert.equal((await inspect(A, live)).status, 403);
      assert.throws(() => stage.grant(a.principal), /lease-not-owned/);
    }
    for (const patch of [{ scope: 'other' }, { version: 2 }, { expiresAtMs: 99999 }]) {
      inject(x => ({ ...x, ...patch }));
      assert.throws(() => stage.grant(a.principal), /lease-not-owned/);
    }
    inject(x => x);
    advance(120000);
    assert.throws(() => stage.grant(a.principal), /lease-not-owned/);
    assert.deepEqual(calls, []);
  } finally { stage.stop(); A.port.close(); }
});
