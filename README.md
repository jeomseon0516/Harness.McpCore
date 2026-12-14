# Harness.McpCore

Scope MCP tool calls to an authenticated owner and an active lease in your own trusted Node.js host. This package exports the routing core and an optional MessagePort staging adapter. It does not open a listener or launch a process. Node.js 22 or later, no runtime dependencies.

## Local install

The candidate is not available from a public registry. In a separate consumer directory, with the verified local tarball:

```sh
npm init --yes
npm install --offline --ignore-scripts ./jeomseon-mcp-route-core-0.2.1.tgz
```

```js
import { createGateway } from '@jeomseon/mcp-route-core';

const gateway = createGateway({ version: 1, scope: 'example', tools: ['inspect'] }, {
  lookupLease: () => null,    // Supply your trusted host lease lookup.
  callTool: () => { throw new Error('No upstream configured'); },
});
const control = gateway.attach('example-owner'); // The host authenticates this first.
```

The fail-closed example grants no routes. Supply a trusted host lease authority and fixed approved tool handlers before attaching consumers. Never expose host grant/revoke or an arbitrary upstream URL to clients. See [the staging test](staging/verify.mjs) in the source tree for an end-to-end local example using synthetic leases and targets.

## 구조와 권한 경계

- `index.mjs`의 `createGateway(config, {lookupLease, callTool, now})`가 권한 주체다. 호스트는 인증된 소유자에 대해 한 번 `attach(owner)`한다. 제어면은 grant/revoke, 소비자 데이터면은 JSON-RPC 2.0 handle, 선택적 읽기 전용 관찰자는 status다. 코드가 같은 JS 프로세스 안의 악성 모듈까지 격리하지는 않는다.
- `config.schema.json`은 scope·도구 허용 목록과 TTL(기본 14400초, 30~86400초)을 정의한다. `status.schema.json`은 해당 scope/owner의 유효한 route 목록만 내보낸다. bearer와 저장 경로는 출력하지 않는다.
- `@jeomseon/mcp-route-core/staging/v1`의 `createStagingV1`은 호스트가 사전에 배정한 불투명 principal 객체, owner, project, instance, 고정 inspect 함수를 묶는다. connect는 principal에 바인딩된 MessagePort 하나를 반환한다. 호스트만 grant·revoke·status·stop을 가진다. 포트 메시지의 owner, URL 또는 셸 문자열로 호출 대상을 정할 수 없다.
- 호스트가 제공하는 동기식 `readLease(scope, project, owner)`는 신뢰하는 권한 주체의 응답 `{version:1, scope, expiresAtMs, lifecycle}` 또는 null을 반환한다. lifecycle은 `status, project_path, owner_session, instance, lease_id, transport, http_url`을 담는다. scope와 만료는 staging 권한 주체가 제공하는 필드다. 기존 lifecycle status에 이 두 필드가 있다고 가정하지 않는다. grant와 매 요청에서 소유권, 실행 상태, 인스턴스, HTTP 전송, 고정 origin과 lease 세대를 확인한다. 조회 오류·불일치·만료는 거부한다.
- bearer는 서버가 생성한 256비트 난수다. core는 해시를 키로 저장한다. route와 MCP 세션은 메모리에 있고, 인스턴스를 바꿔 요청하거나 다른 세션에 bearer를 결합하면 거부한다. TTL은 lease 만료를 넘지 않는다. 재발급·회수 후 기존 bearer는 무효다. 진행 중인 호출의 취소는 호스트가 담당한다.
- MCP는 2025-06-18의 initialize, notifications/initialized, tools/list, tools/call, ping 부분집합이다. MessagePort 요청은 `{requestId, json, authorization?, sessionId?}`, 응답은 `{requestId, status, body?, sessionId?}`다. grant 이전 연결은 빈 도구 목록을 받는다. staging은 고정된 inspect만 노출한다. 실제 HTTP, SSE, Unity 어댑터, 파일 기반 운영 상태, OS 서비스 제어는 포함하지 않는다.

## Local release and rollback

From the checked-out candidate, with a consistent Node/npm version, run `npm pack --dry-run --ignore-scripts --json` and verify the allowlist: package metadata, LICENSE, NOTICE, README, release notes, core, two schemas, staging adapter, and core test. Then write `npm pack --offline --ignore-scripts` into a fresh output folder and record the SHA-256. Keep the previous verified tarball and pin file in a separate slot. To roll back, reinstall that verified artifact into an empty directory and reissue grants from the host authority; never copy active bearer values or sessions across versions.

This is a MessagePort and in-process fixture proof, not actual TCP/HTTP or production Unity/gateway compatibility. Publishing is intentionally disabled (`private: true`); no registry or remote is configured.

MIT. See [LICENSE](LICENSE), [NOTICE](NOTICE.md), and [RELEASE-NOTES.md](RELEASE-NOTES.md).
