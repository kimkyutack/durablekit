# Cloudflare 실환경 검증 현황 (Phase 5 준비)

작성일: 2026-12-07. 기준 커밋: `e4c46d0` + 이 문서와 함께 바뀐 `verify/` 변경.

> **실제 Cloudflare에서 실행한 검증은 없다.** 아래 표의 "Cloudflare" 열은 모두 **미검증**이다. "로컬" 열은 workerd + SQLite(`@cloudflare/vitest-plugin`) 결과이며, eviction과 비정상 종료는 `evictDurableObject`, `abortAllDurableObjects`로 흉내 낸 것이다. 로컬 통과는 같은 동작이 Cloudflare에서도 성립한다는 증거가 아니다.

참고: 이 문서의 "Phase 5"는 Cloudflare 실환경 검증 작업을 뜻한다. [IMPLEMENTATION_PLAN](IMPLEMENTATION_PLAN.md)의 Phase 5(testing toolkit and examples)와는 다르다.

## 1. 검증 대상별 상태

ID는 [CLOUDFLARE_VERIFICATION_PLAN](CLOUDFLARE_VERIFICATION_PLAN.md)의 항목이다.

| 대상                          | 로컬 증거 (파일 · 테스트)                                                                                                                                                                        | 로컬 | Cloudflare에서만 확인할 수 있는 것                                                                                               | Cloudflare |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| WebSocket Hibernation API     | `tests/integration/websocket-hibernation.test.ts` (attachment, tag, auto-response), `tests/room/attachment-recovery.test.ts` T9, `verify/test/harness.test.ts` "after eviction the same socket…" | 통과 | 실제 hibernation 진입과 소요 시간(I2-1), 막는 조건(I2-2, `AlarmProbe` a1–a3 포함), 깨어날 때 생성자 재실행과 `seenAt` 복원(I2-3) | 미검증     |
| WebSocket close · 재연결      | `websocket-hibernation.test.ts` close handling, `tests/room/session.test.ts` S·T·A7, `verify/test/verify.test.ts` 재연결                                                                         | 통과 | 실제 네트워크의 close code·close 이벤트 도착 시점, 모바일 망 전환(V-M1)                                                          | 미검증     |
| Session recovery · 1회용 토큰 | `session.test.ts` A1–A7·W1–W9, `tests/room/handshake.test.ts` H13, `harness.test.ts` "resume after eviction…"                                                                                    | 통과 | 실제 hibernation 뒤 복구(I2-4), 배포를 사이에 둔 복구(V-D1)                                                                      | 미검증     |
| Alarm 기반 만료·정리          | `tests/room/alarm.test.ts` AL1–AL15, `repair-alarm.test.ts` A1–A6, `idle.test.ts`, `harness.test.ts` I1-1·I1-2 대체 테스트                                                                       | 통과 | 만료 지연(I1-1), idle 4408 지연(I1-2), 24시간 반복(I1-3), 대량 만료(I1-5), 플랫폼 재시도(I1-6), 재시작 후 복구(I1-8)             | 미검증     |
| SQLite transaction · 동시성   | `tests/integration/sqlite-storage.test.ts`, `tests/room/concurrency.test.ts`, `failure-handling.test.ts`, `storage-failure.test.ts`, `idempotency.test.ts`                                       | 통과 | 계획에 별도 항목 없음. 같은 workerd 의미론이라 로컬 증거로 대체한다. 실부하는 범위 밖(PLAN 11장)                                 | 미검증     |
| Room state sync               | `tests/room/sync.test.ts` (1–53, 34), `harness.test.ts` "concurrent broadcasts…"                                                                                                                 | 통과 | hibernation 전후 전달 일관성(I2-6)                                                                                               | 미검증     |
| Worker 재시작·배포 후 세션    | `alarm.test.ts` AL10, `repair-alarm.test.ts` A6, `idempotency.test.ts` eviction·abort, `harness.test.ts` "after abortAllDurableObjects…"                                                         | 통과 | deferred 배포(D1-1), 배포 중 요청 손실·중복(D1-2), 즉시·강제 전환(D1-R), 배포 중 만료 복구(I1-8 b)                               | 미검증     |
| 오류·비정상 종료 복구         | `storage-failure.test.ts` F-1–F-9, `failure-handling.test.ts` B1·B1b, `closing-lifecycle.test.ts`, `harness.test.ts` abort                                                                       | 통과 | 플랫폼의 `alarm()` 예외 재시도(I1-6). `setAlarm` 실패(I1-7) 등은 Cloudflare에서 재현할 수 없다(PLAN 10장)                        | 미검증     |

## 2. 이번에 추가한 것 (로컬 전용)

| 파일                                                                 | 내용                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify/src/room.ts`                                                 | room 정의를 공통 함수로 묶고 `VerifyIdle30Room`(idle 30초, grace 60초, 최대 1000명), `VerifyIdle90Room`(idle 90초, grace 120초)을 추가했다. room 이름 접두사로 class를 고른다. `alarm()`은 override하지 않는다 |
| `verify/src/probe.ts`                                                | `AlarmProbe`: SDK를 쓰지 않는 순수 Durable Object. 자체 `alarm()`이 지정한 횟수만큼 예외를 던지고 매 실행을 기록한다. ticket으로 여는 hibernatable WebSocket에서 `whoami`에 답한다                             |
| `verify/src/index.ts`                                                | 접두사별 라우팅, `POST /v/probes/<name>/arm·status·reset` (모두 Bearer `VERIFY_TOKEN`)                                                                                                                         |
| `verify/src/env.ts`, `verify/wrangler.jsonc`, `verify/test/env.d.ts` | 새 binding 3개와 sqlite class 선언                                                                                                                                                                             |
| `verify/test/harness.test.ts`                                        | 로컬 테스트 15개 (아래 3장)                                                                                                                                                                                    |

SDK(`src/`)와 기존 테스트는 바꾸지 않았다.

로컬에서 관찰한 것 (Cloudflare 동작으로 단정하지 않는다):

- workerd에서는 `alarm()`이 예외를 던지기 전에 쓴 SQLite 쓰기가 남았다. Cloudflare에서 같은지는 문서에 없다. `AlarmProbe`는 매 실행을 저장소와 로그(`probe-alarm`) 양쪽에 남기므로 I1-6에서 비교할 수 있다.

## 3. 로컬 테스트 결과 (2026-12-07)

| 명령                                                                         | 결과                                                                                            |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `npm test`                                                                   | 35 files, 493 passed                                                                            |
| `npx vitest run --config verify/scripts/vitest.config.ts`                    | 2 files, 29 passed (3회 반복 모두 통과)                                                         |
| `npm run format:check`, `lint`, `typecheck`, `build`, `pack:check`           | 통과                                                                                            |
| `npx tsc -p verify/tsconfig.json`, `npx tsc -p verify/scripts/tsconfig.json` | 통과                                                                                            |
| `npx wrangler deploy --dry-run --outdir <scratch> -c verify/wrangler.jsonc`  | bundle 177.77 KiB / gzip 44.80 KiB, DO binding 5개. 업로드 없음. bundle에 placeholder 토큰 없음 |

변이 검사: idle-30 room의 idle 값을 90초로 바꾸면 2개, `vrf-i30-` 라우팅을 바꾸면 3개, `AlarmProbe`가 예외를 던지지 않게 하면 1개 테스트가 실패했다. 마지막 검사는 처음에 통과해 버려서(기록만 확인하고 예외 전파를 확인하지 않음) 테스트를 강화했다.

## 4. 실환경 검증 전제조건

**계정과 권한**

- Cloudflare 계정 1개와 workers.dev 서브도메인. 메인테이너가 `npx wrangler login`의 브라우저 승인을 직접 한다 (RUNBOOK R1).
- 필요한 권한: Workers 스크립트 편집(배포·secret·삭제), 로그 조회(`wrangler tail`). wrangler login은 기본적으로 더 넓은 OAuth 범위를 요청하므로, 범위를 줄이려면 권한을 제한한 API token을 쓴다 [실행 전 대시보드에서 확인].
- SQLite-backed Durable Object를 Free 플랜에서 쓸 수 있는지, 현재 한도는 실행 직전에 다시 확인한다 (RUNBOOK R0).

**생성·변경될 Cloudflare 리소스** (G1 배포 시)

| 리소스                           | 내용                                                                                           |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| Worker script                    | `durablekit-verify-staging` 1개                                                                |
| Durable Object class (SQLite)    | `VerifySessionRoom`, `VerifyIdle30Room`, `VerifyIdle90Room`, `AlarmProbe`, `VerifyControl`     |
| 공개 URL                         | `durablekit-verify-staging.<subdomain>.workers.dev` (route·custom domain 없음, preview URL 끔) |
| secret                           | `VERIFY_TOKEN` 1개 (`openssl rand -base64 32`로 만든 값, 대화형 입력)                          |
| 로그                             | Workers Logs(`observability.enabled`)와 `wrangler tail`                                        |
| KV, D1, R2, Queue, custom domain | 없음                                                                                           |

**비용**: Free 플랜 기준 추가 비용 없음으로 계획했다 (PLAN 9장). 한도를 넘으면 과금 대신 요청이 실패하고, 그 실행은 무효로 처리한다. Workers Logs 단가·보존 기간과 계정 플랜은 실행 전에 확인한다 [미확인].

**실행할 명령** (각 단계 승인 후에만. 지금은 하나도 실행하지 않았다)

```bash
npx wrangler login
```

```bash
npx wrangler secret put VERIFY_TOKEN --config verify/wrangler.jsonc
```

```bash
npx wrangler deploy --config verify/wrangler.jsonc
```

```bash
VERIFY_URL=https://durablekit-verify-staging.<subdomain>.workers.dev VERIFY_TOKEN=<secret> node --experimental-strip-types verify/scripts/smoke.ts
```

```bash
npx wrangler tail --config verify/wrangler.jsonc --format json > verify/logs/<run-id>.jsonl
```

정리(G5, 되돌릴 수 없음, 별도 승인):

```bash
npx wrangler delete --config verify/wrangler.jsonc
```

## 5. 남은 일과 다음 단계

1. **러너 `verify/runner.mjs`와 집계 `verify/report.mjs` 구현 (로컬, 승인 불필요).** G1 smoke test는 지금 코드로 가능하지만, I1·I2 측정은 러너 없이 실행할 수 없다. 러너는 먼저 로컬 `wrangler dev`(원격 영향 없음)에 붙여 검증한다.
2. 동시에 열린 room 20개 제한 구현 (PLAN 2.0 미구현 항목).
3. G1 승인 요청: 4장의 리소스·명령으로 첫 배포와 smoke test.
4. G2–G4: PLAN 5–8장 순서대로, 단계마다 승인.
