# DurableKit 제출 증거 자료

> 작성일: 2026-12-07 · [SUBMISSION_REPORT.md](SUBMISSION_REPORT.md)의 주장마다 근거를 둔다. 여기에 없는 수치는 보고서에 쓰지 않는다.

## 1. 공개 위치

| 위치   | 기준                                                 | 심사자 확인  |
| ------ | ---------------------------------------------------- | ------------ |
| **A**  | 작성 시점 공개 `main` = `cb8b4d9` (2026-12-03)       | 가능         |
| **B1** | 작성 시점 로컬 커밋: `0818c75`, `98a5c89`, `cf148ee` | 공개 후 가능 |
| **B2** | 작성 시점 미커밋 작업                                | 공개 후 가능 |

이 문서는 B1·B2와 같은 푸시로 함께 공개하는 것을 전제로 썼다. 그 전까지 B1·B2는 공개되지 않은 로컬 작업이다.

작성 시점 확인 방법(2026-12-07):

- `git ls-remote origin refs/heads/main` → `cb8b4d9cb7e510b40404534717e574a0af49fb20`
- GitHub API `repos/kimkyutack/durablekit` → `"visibility": "public"`, `"default_branch": "main"`, `"license": null` (같은 날 이후 Apache-2.0 `LICENSE`를 추가함)
- `git log origin/main..HEAD` → 커밋 3개

## 2. 위치별 내용

| 위치 | 기능                                                                                                                                                       | 결정 문서             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| A    | 방 생명주기, 메시지 핸들러, 프로토콜 v1·에러 코드, 파이프라인 강화(3.0), 멱등성 v2(3.1), 상태 동기화(3.2), CI                                              | ADR-0001 – 0021, 0023 |
| B1   | 세션·재접속 grace, `dk:hello` 핸드셰이크, resume token, SDK 소유 alarm, 스키마 v3, 저장소 실패 테스트, Phase 4 계획                                        | ADR-0022, 0024        |
| B2   | rate limit·admission·값 개수 제한(4.1), validate 타임아웃(4.2a), idle timeout·heartbeat(4.2b), Cloudflare 검증 계획 문서, 검증 Worker `verify/`, 제출 문서 | ADR-0025 – 0027       |

## 3. 테스트 실행 기록

모두 2026-12-07 KST, macOS, Node 로컬 실행. workerd + SQLite(`@cloudflare/vitest-plugin`)이며 Cloudflare 실환경이 아니다.

| 대상                  | 방법                                                          | 시작     | 결과                          |
| --------------------- | ------------------------------------------------------------- | -------- | ----------------------------- |
| B2 작업 트리          | `npm test`                                                    | 09:22:11 | 35 files / 493 passed, exit 0 |
| B2 작업 트리 (재실행) | `npm test`                                                    | 09:39:32 | 35 files / 493 passed, exit 0 |
| B2 검증 Worker        | `npx vitest run --config verify/scripts/vitest.config.ts`     | 09:40:04 | 1 file / 13 passed, exit 0    |
| B2 작업 트리 (최종)   | `npm test`                                                    | 10:52:03 | 35 files / 493 passed, exit 0 |
| B2 검증 Worker (최종) | `npx vitest run --config verify/scripts/vitest.config.ts`     | 10:52:35 | 1 file / 14 passed, exit 0    |
| A 공개 `main`         | `git archive origin/main`을 별도 폴더에 풀고 `npx vitest run` | 09:40:19 | 15 files / 224 passed, exit 0 |
| B1 로컬 `HEAD`        | `git archive HEAD`를 별도 폴더에 풀고 `npx vitest run`        | 09:40:55 | 20 files / 305 passed, exit 0 |

- 검증 Worker 테스트가 13개에서 14개로 늘어난 것은 09:40 실행 뒤 "공개 placeholder 토큰은 테스트 전용 바인딩 없이는 거부" 테스트를 추가했기 때문이다. 이 변경 뒤 최종 실행 결과가 현재 기준이다.
- A와 B1은 작업 트리를 건드리지 않도록 `git archive`로 내보낸 복사본에서, 같은 `node_modules`를 연결해 실행했다.
- 출력에 보이는 `spike: deliberate failure inside webSocketMessage`와 `alarm handler canceled`는 테스트가 의도한 장애 주입·정리 로그다.

같은 날 로컬에서 함께 확인한 항목(B2): `npm run format:check`, `lint`, `typecheck`, `build`, verify용 `tsc`와 `eslint verify` 통과. `wrangler deploy --dry-run`(verify) 통과, 170.67 KiB / gzip 43.22 KiB (최종 재확인), 번들에 테스트 토큰 없음. 실제 배포는 하지 않았다.

### GitHub Actions CI (공개 후 추가 증거)

위 표는 공개 전 로컬 기록이다. 그 뒤 공개된 `main`에서 GitHub Actions가 실행되었다.

| 항목      | 값                                                                                                    |
| --------- | ----------------------------------------------------------------------------------------------------- |
| commit    | `79cd029` (2026-12-07, Apache-2.0 적용 커밋)                                                          |
| 실행      | [CI run 47732739239](https://github.com/kimkyutack/durablekit/actions/runs/47732739239), event `push` |
| 결과      | **success**                                                                                           |
| 품질 작업 | `npm ci`, `format:check`, `lint`, `typecheck`, `build`, `pack:check` 모두 success                     |
| 테스트    | Test (Node 22), Test (Node 24), Test (Node 26): `npm ci`, `npm test` 모두 success                     |

- 출처 구분: Node 22 / 24 / 26 테스트 성공은 GitHub Actions 작업 결과(공개 API로 확인)다. 테스트 개수 493개는 CI 로그에서 확인한 값이 아니라 위 표의 2026-12-07 로컬 실행 결과다. CI 로그 원문은 로그인이 필요해 확인하지 않았다.
- 직전 커밋 `b26e23e`의 CI도 success였다.
- `verify/` 테스트(14개)는 CI 대상이 아니다.

### 심사자가 재현하는 방법 (A)

```bash
git clone https://github.com/kimkyutack/durablekit.git
```

```bash
cd durablekit && npm ci && npm test
```

## 4. 주장별 근거

| 보고서 절 | 주장                                  | 테스트                                                                                                                                                                                                                                                                                                           | 위치                   |
| --------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| §4        | Worker 헬퍼, DO 선언                  | `tests/room/lifecycle.test.ts`, `tests/integration/lifecycle.test.ts`                                                                                                                                                                                                                                            | A                      |
| §5        | SQLite 스키마, 마이그레이션           | `tests/room/migration.test.ts`, `tests/integration/sqlite-storage.test.ts`                                                                                                                                                                                                                                       | A, B1                  |
| §5        | 저장소 실패 주입                      | `tests/room/storage-failure.test.ts`                                                                                                                                                                                                                                                                             | B1                     |
| §6        | Hibernatable WS API, attachment·태그  | `tests/integration/websocket-hibernation.test.ts`                                                                                                                                                                                                                                                                | A                      |
| §6        | attachment 복구(fail closed)          | `tests/room/attachment-recovery.test.ts` (로컬 대용 `evictDurableObject`)                                                                                                                                                                                                                                        | B2                     |
| §7        | 세션, 핸드셰이크, resume token, alarm | `tests/room/session.test.ts`, `tests/room/handshake.test.ts`, `tests/unit/protocol-handshake.test.ts`, `tests/room/alarm.test.ts`                                                                                                                                                                                | B1                     |
| §8        | 멱등성 v2, 상태 동기화                | `tests/room/idempotency.test.ts`, `tests/unit/fingerprint.test.ts`, `tests/room/concurrency.test.ts`, `tests/room/sync.test.ts`, `tests/unit/sync-internals.test.ts`                                                                                                                                             | A (D11 인수 동작은 B1) |
| §9        | rate limit, admission, 값 개수 제한   | `tests/room/rate-limit-state.test.ts`, `tests/room/value-limit.test.ts`, `tests/unit/validate-admission.test.ts`, `tests/unit/value-scanner.test.ts`, `tests/unit/json-value-count-reference.test.ts`                                                                                                            | B2                     |
| §10       | validate 타임아웃, idle timeout       | `tests/room/validate-timeout.test.ts`, `tests/room/validate-participants.test.ts`, `tests/unit/validate-timeout-option.test.ts`, `tests/unit/validate-snapshots.test.ts`, `tests/room/idle.test.ts`, `tests/unit/idle-option.test.ts`, `tests/room/closing-lifecycle.test.ts`, `tests/room/repair-alarm.test.ts` | B2                     |
| §11       | 프로토콜·에러 코드·export 고정        | `tests/unit/protocol.test.ts`, `tests/unit/runtime.test.ts`                                                                                                                                                                                                                                                      | A (B2에서 갱신)        |
| §13       | 검증 Worker                           | `verify/test/verify.test.ts`                                                                                                                                                                                                                                                                                     | B2                     |

## 5. 없는 증거 (보고서에서 주장하지 않음)

- Cloudflare 실환경 결과(배포, 실제 hibernation, alarm, 배포 중 연결 유지)
- 부하·지연·비용 측정치
- 사용자, 다운로드, 운영 기록, 외부 도입 사례
- B1·B2에 대한 GitHub CI 실행 기록 (작성 시점 기준. 공개 후 `79cd029`에서 CI가 성공했다: §3 "GitHub Actions CI")
