import { MessageChannel } from 'node:worker_threads';
import { createGateway } from './index.mjs';

// Host-only API. A principal is an object capability issued by the staging host.
// The client receives only its MessagePort and, after grant, its own bearer.
export function createStagingV1({ version, scope, upstream, bindings, ttlSeconds = 14400 },
                                { readLease, now = Date.now }) {
  if (version !== 1 || typeof readLease !== 'function' || !Array.isArray(bindings) || !bindings.length) {
    throw new TypeError('invalid staging v1 configuration');
  }
  const origin = new URL(upstream);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || upstream !== origin.origin) {
    throw new TypeError('expected canonical fixed loopback origin');
  }
  const principals = new Map();
  const owners = new Map();
  for (const { principal, owner, project, instance, inspect } of bindings) {
    if (!principal || typeof principal !== 'object' || principals.has(principal) || owners.has(owner) ||
        typeof project !== 'string' || !project || typeof instance !== 'string' ||
        !/^[^@\s]+@[0-9a-f]{16}$/.test(instance) || typeof inspect !== 'function') {
      throw new TypeError('invalid or duplicate staging binding');
    }
    principals.set(principal, owner);
    owners.set(owner, { project, instance, inspect });
  }
  const gateway = createGateway({ version: 1, scope, tools: ['inspect'], ttlSeconds }, {
    now,
    lookupLease(owner, requestedScope) {
      if (!owners.has(owner) || requestedScope !== scope) return null;
      const { project, instance } = owners.get(owner);
      const snapshot = readLease(scope, project, owner);
      const lease = snapshot?.lifecycle;
      if (snapshot?.version !== 1 || snapshot.scope !== scope || lease?.status !== 'running' ||
          lease.project_path !== project || lease.owner_session !== owner || lease.transport !== 'http' ||
          lease.http_url !== upstream || lease.instance !== instance) return null;
      return { running: true, owner, scope, instance, id: lease.lease_id, expiresAtMs: snapshot.expiresAtMs };
    },
    callTool({ owner, instance, name }) {
      const binding = owners.get(owner);
      if (binding?.instance !== instance || name !== 'inspect') throw new Error('unbound target');
      return binding.inspect();
    }
  });
  const peers = new Map([...principals].map(([principal, owner]) => [principal, gateway.attach(owner)]));
  const ports = new Set();
  function peerFor(principal) {
    const peer = peers.get(principal);
    if (!peer) throw new Error('unauthorized principal');
    return peer;
  }
  function connect(principal) {
    const peer = peerFor(principal);
    const { port1, port2 } = new MessageChannel();
    ports.add(port1);
    port1.once('close', () => ports.delete(port1));
    port1.on('message', async envelope => {
      if (!Number.isSafeInteger(envelope?.requestId)) return;
      const { requestId, authorization, sessionId, json } = envelope;
      try {
        const reply = await peer.handle({ authorization, sessionId, json });
        if (peers.has(principal)) port1.postMessage({ requestId, ...reply });
      } catch {
        if (peers.has(principal)) port1.postMessage({ requestId, status: 502 });
      }
    });
    return port2;
  }
  return Object.freeze({
    connect,
    grant: principal => peerFor(principal).control.grant(),
    revoke: (principal, routeId) => peerFor(principal).control.revoke(routeId),
    status: principal => peerFor(principal).status(),
    stop() {
      peers.clear();
      principals.clear();
      owners.clear();
      for (const port of ports) port.close();
      ports.clear();
    }
  });
}
