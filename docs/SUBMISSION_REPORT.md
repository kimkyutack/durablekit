# DurableKit 기술 보고서

> 작성일: 2026-12-07 · 대상: OpenAI Codex for Open Source 신청 참고 자료 · 상태: **초안(메인테이너 검토 전)**
>
> DurableKit은 **pre-alpha** 단계다. 패키지는 배포되지 않았고, 사용자·운영 실적·성능 측정치·외부 도입 사례는 **없다**. 이 보고서는 그런 수치를 주장하지 않는다.

## 0. 이 보고서를 읽는 방법

### 0.1 상태 표시

| 표시            | 의미                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------- |
| **[구현]**      | 코드가 존재한다.                                                                                  |
| **[로컬 검증]** | workerd + SQLite(`@cloudflare/vitest-plugin`) 로컬 테스트로 확인했다. Cloudflare 실환경이 아니다. |
| **[CF 미검증]** | 실제 Cloudflare 계정·배포 환경에서 아직 확인하지 않았다.                                          |
| **[미완료]**    | 아직 구현하지 않았거나 검증하지 않았다.                                                           |

### 0.2 공개 위치

작성 시점(2026-12-07) GitHub 공개 `main`은 `cb8b4d9`였고, 그 뒤의 작업은 로컬에만 있었다. 각 기능이 어느 단계에서 들어왔는지 아래 위치로 표시한다.

| 위치   | 내용                                                                               | 확인한 테스트 결과 (2026-12-07 KST, 로컬 실행)              |
| ------ | ---------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **A**  | 작성 시점에 이미 공개된 `main` (`cb8b4d9`)                                         | 15 files / 224 tests passed (09:40)                         |
| **B1** | 작성 시점 로컬 커밋 (`0818c75`, `98a5c89`, `cf148ee`): Slice 3.3 세션 복구         | 20 files / 305 tests passed (09:40)                         |
| **B2** | 작성 시점 미커밋 작업: Slice 4.1 / 4.2a / 4.2b, Cloudflare 검증 계획과 검증 Worker | 35 files / 493 tests passed (10:52), verify 14 / 14 (10:52) |

이 보고서는 B1·B2와 **같은 푸시로 함께 공개**하는 것을 전제로 썼다. 이 문서가 GitHub에서 보인다면 B1·B2도 같은 `main`에 있다. 그 전까지 B1·B2는 공개되지 않은 로컬 작업이다. 위 테스트 수치는 메인테이너가 로컬에서 실행한 결과이며, 공개 후의 GitHub CI 결과는 이 문서에 포함되어 있지 않다. 세부 기록은 [SUBMISSION_EVIDENCE.md](SUBMISSION_EVIDENCE.md).

---

## 1. 소개 및 문제 정의

**DurableKit**은 Cloudflare Workers와 SQLite 기반 Durable Objects(DO) 위에서 실시간 멀티플레이 애플리케이션(협동·파티 게임, 로비, 협업 세션)을 만드는 TypeScript 툴킷이다. 방(room) 하나가 Durable Object 하나에서 실행된다.

Durable Objects는 단일 스레드, 강한 일관성, 영속 저장소를 갖춘 좋은 기본 단위지만, 실시간 방 서버를 만들려면 개발자가 직접 풀어야 하는 문제가 많다.

| 문제                      | 직접 구현할 때 흔히 생기는 결함                        |
| ------------------------- | ------------------------------------------------------ |
| WebSocket Hibernation     | 메모리 상태에 의존하다 hibernation 후 접속자 정보 유실 |
| 재접속                    | 끊긴 사용자의 자리를 즉시 버리거나, 반대로 영원히 점유 |
| 중복 요청                 | 재전송된 명령이 두 번 반영                             |
| 상태 동기화               | 클라이언트별 공개 범위 처리 누락, 실패 시 무응답       |
| 과부하                    | 한 참가자가 프레임을 쏟아내 방 전체가 지연             |
| 반쯤 끊긴 연결(half-open) | `webSocketClose`가 오지 않아 좌석이 계속 점유          |
| 저장소 실패·스키마 변경   | 트랜잭션 경계 오류, 비파괴 마이그레이션 부재           |

DurableKit은 이 문제들을 SDK 계층의 일관된 규칙으로 다루고, 규칙마다 결정 기록(ADR)과 테스트를 남기는 것을 목표로 한다([PRODUCT_SPEC.md](PRODUCT_SPEC.md)).

## 2. 핵심 가치와 차별성

1. **서버 권한**: 상태 변경은 서버의 `validate` → 핸들러 → SQLite 트랜잭션을 거쳐서만 일어난다. [구현][로컬 검증] · A
2. **보장 범위를 문서로 명시**: 보장하지 않는 것(전달 보장, Cloudflare 미검증 동작)을 문서에 적는다. [구현] · A, B2(ADR-0025)
3. **결정 추적성**: ADR과 슬라이스별 설계 문서. 공개 `main`에는 ADR 22개(0001–0021, 0023), 로컬에는 27개(0001–0027). [구현] · A, B1, B2
4. **Cloudflare 전용 설계**: 다른 런타임 호환 계층 없이 DO의 단일 스레드, `transactionSync`, Hibernation, Alarm에 맞춘다(ADR-0001–0003). [구현] · A
5. **인증은 애플리케이션 책임**: SDK는 Worker가 인증한 참가자 ID만 받는다. 재접속 토큰은 인증의 대체가 아니다(ADR-0022 D25). [구현] · B1

경쟁 제품과의 정량 비교(성능·비용)는 하지 않았다. [미완료]

## 3. 아키텍처

```
Client ──HTTP/WS──▶ Worker (앱 코드: 인증, 라우팅)
                     │  createRoom / connectToRoom / closeRoom   (src/worker/room-client.ts)
                     ▼
              Room Durable Object  (defineRoom(...).DurableObject)
               ├─ ingress: 크기·JSON·값 개수 검사, 토큰 버킷        [B2]
               ├─ admission: 큐·풀 회계, validate 상한             [B2]
               ├─ pipeline: parse → validate → handler → commit     [A]  (validate 타임아웃 [B2])
               ├─ room-store: SQLite `_dk_` 테이블                  [A]  (스키마 v3 [B1])
               ├─ sync: 참가자별 view, dk:sync / dk:sync-error      [A]
               ├─ session: dk:hello/dk:welcome, resume token, grace [B1]
               └─ alarm(): SDK 소유 단일 슬롯 스케줄러              [B1]
```

- 로컬 작업 트리 기준 `src/` TypeScript 6,543줄, 테스트(`tests/` + `verify/test`) 12,864줄(`wc -l`). [구현] · B2 기준
- 공개 진입점 `durablekit`, `durablekit/protocol`. 패키지는 `private: true`이며 npm에 배포하지 않았다. [미완료: 배포]
- 라이선스: Apache-2.0 ([LICENSE](../LICENSE), 2026-12-07 적용).
- 상세: [ARCHITECTURE.md](ARCHITECTURE.md), [PROTOCOL.md](PROTOCOL.md), [ROOM_LIFECYCLE.md](ROOM_LIFECYCLE.md)

## 4. Workers + Durable Objects 활용

| 항목                                                                        | 상태              | 위치 |
| --------------------------------------------------------------------------- | ----------------- | ---- |
| 방 1개 = DO 1개, 이름 기반 주소                                             | [구현][로컬 검증] | A    |
| Worker 측 헬퍼 `createRoom` / `connectToRoom` / `closeRoom`, 타입 있는 결과 | [구현][로컬 검증] | A    |
| 참가자 신원은 Worker가 전달(ADR-0017), RPC 경계 값은 평탄한 JSON(ADR-0018)  | [구현][로컬 검증] | A    |
| wrangler `exports`로 SQLite 저장소 DO 선언(ADR-0008)                        | [구현][로컬 검증] | A    |
| 실제 Cloudflare 배포에서의 동작                                             | [CF 미검증]       | —    |

## 5. SQLite 영속성

- 내부 테이블 `_dk_` 접두사, 시작 시 스키마 검사(ADR-0016). [구현][로컬 검증] · A
- 비파괴 마이그레이션: v1 → v2 [A], v2 → v3 [B1]. `tests/room/migration.test.ts`. [구현][로컬 검증]
- 생명주기 전이를 `(connection_id, status)` 또는 `expires_at` 펜스 안에서 한 번만 커밋(ADR-0022 D22). [구현][로컬 검증] · B1
- `sql.exec` 패치로 저장소 실패 주입(`tests/room/storage-failure.test.ts`). [구현][로컬 검증] · B1
- 실제 Cloudflare에서 `transactionSync`가 실패하는 방식은 공식 문서에 명시되어 있지 않다. [CF 미검증]

## 6. WebSocket 및 Hibernation 설계

- Hibernatable WebSocket API만 사용, 연결 메타데이터는 소켓 attachment에 저장(ADR-0003, ADR-0012). `tests/integration/websocket-hibernation.test.ts`는 attachment·태그 저장, auto-response, close 처리를 workerd에서 확인한다. [구현][로컬 검증] · A
- attachment v3(`phase: "closing"`), 복구 실패 시 fail closed(1011). `tests/room/attachment-recovery.test.ts`는 로컬 대용인 `evictDurableObject`로 인스턴스 재생성을 흉내 낸다. [구현][로컬 검증] · B2
- **실제 hibernation과 eviction**, 배포 시 연결 끊김, 유휴 상태에서의 auto-response 동작은 로컬 테스트로 재현할 수 없다. [CF 미검증]

## 7. 세션 복구와 재접속 (Slice 3.3)

모두 위치 **B1**이다.

- `reconnectGraceMs`(기본 0 = 기존 동작): 끊긴 참가자의 좌석을 유예 기간 동안 유지하고, 만료 시 `onLeave("expired")`(ADR-0022). `tests/room/session.test.ts`. [구현][로컬 검증]
- `dk:hello` / `dk:welcome` 핸드셰이크, 재접속 토큰(해시만 저장, 1회용, 회전)(ADR-0024). `tests/room/handshake.test.ts`, `tests/unit/protocol-handshake.test.ts`. [구현][로컬 검증]
- 대기 핸드셰이크는 방당 64개, 기한 10초. [구현][로컬 검증]
- 유예 만료는 SDK 소유 alarm과 lazy 만료의 두 경로로 처리한다. `alarm()`은 인스턴스의 쓰기 불가 own property이며 하위 클래스의 재정의는 무시하고 보고한다(D21). `tests/room/alarm.test.ts`. [구현][로컬 검증]
- 실제 Cloudflare에서 alarm 지연·중복, own-property `alarm` 디스패치, 핸드셰이크 중 hibernation. [CF 미검증]

## 8. 멱등성과 상태 동기화

- 멱등성 v2: 요청 ID + 페이로드 지문 원장, 저장된 결과 재생, 다른 페이로드는 `IDEMPOTENCY_CONFLICT`(ADR-0019). `tests/room/idempotency.test.ts`, `tests/unit/fingerprint.test.ts`. [구현][로컬 검증] · A
- 교체된 연결의 진행 중 요청은 커밋되지 않고 새 연결이 요청 ID를 인수한다(ADR-0022 D11). [구현][로컬 검증] · B1
- 권한 있는 상태 동기화: 참가자별 view, `dk:sync`, 스냅샷 실패 시 `dk:sync-error`(ADR-0021, ADR-0023). 변경당 팬아웃 예산 8 MiB, sync 사용 방의 참가자 상한 100. `tests/room/sync.test.ts`. [구현][로컬 검증] · A
- 대형 방의 CPU 시간과 비용. [미완료: 측정 안 함][CF 미검증]

## 9. Rate limit, 큐, admission control (Slice 4.1)

모두 위치 **B2**이다(ADR-0025).

- 참가자별 ingress 토큰 버킷: 기본 20/s, burst 40, 전체 파싱 전에 차감. 거부 시 `RATE_LIMITED`(`message-rate-limited` / `queue-full` / `room-overloaded`). 감쇠하는 위반 카운터가 임계를 넘으면 4429로 종료. `tests/room/rate-limit-state.test.ts`, `tests/unit/validate-admission.test.ts`. [구현][로컬 검증]
- 추상 단위(au) admission 회계: 참가자 큐 할당(32 링크), 할당 풀, 공유 풀, leave 슬롯, hello 슬롯. 회계 때문에 join이 거부되지는 않는다. [구현][로컬 검증]
- 프레임당 값 개수 16,400 제한(스택을 쓰지 않는 사전 스캐너 + 파싱 후 계수). `tests/room/value-limit.test.ts`, `tests/unit/value-scanner.test.ts`, `tests/unit/json-value-count-reference.test.ts`. [구현][로컬 검증]
- 실제 Cloudflare의 버퍼링, eviction, CPU, 메모리 동작. [CF 미검증]

## 10. Timeout 및 idle timeout (Slice 4.2a / 4.2b)

모두 위치 **B2**이다(ADR-0026, ADR-0027).

- `validateTimeoutMs`(기본 10,000 ms, 범위 100–60,000): 기한을 넘기면 `REQUEST_TIMEOUT`, 늦게 도착한 결과는 커밋하지 않는다. 진행 중 validate 상한(참가자당 8, 풀별 256), 동결·참조 계수 공유 스냅샷. `tests/room/validate-timeout.test.ts`, `tests/unit/validate-timeout-option.test.ts`, `tests/unit/validate-snapshots.test.ts`, `tests/room/validate-participants.test.ts`. [구현][로컬 검증]
- `idleTimeoutMs`(기본 0 = 끔, 범위 30,000–3,600,000, grace > 0 필요): 연결 생존성 판정, SDK가 처리하는 heartbeat(`dk:ping` / `dk:pong`), 4408 `IDLE_TIMEOUT` 종료, 스윕당 최대 256 소켓. `tests/room/idle.test.ts`, `tests/unit/idle-option.test.ts`. [구현][로컬 검증]
- closing 소켓 우선 분류와 repair alarm. `tests/room/closing-lifecycle.test.ts`, `tests/room/repair-alarm.test.ts`. [구현][로컬 검증]
- alarm 지연을 포함한 실제 idle 종료 시점. [CF 미검증]

## 11. 테스트 및 품질 결과

2026-12-07에 메인테이너가 macOS 로컬에서 실행한 결과다. 모든 테스트는 `@cloudflare/vitest-plugin`으로 workerd + SQLite에서 실행된다(ADR-0007). **Cloudflare 실환경 결과가 아니다.**

| 대상                      | 명령                                                      | 결과                  | 심사자 재현     |
| ------------------------- | --------------------------------------------------------- | --------------------- | --------------- |
| A: 공개 `main` `cb8b4d9`  | `npx vitest run`                                          | 15 files / 224 passed | 가능            |
| B1: 로컬 `HEAD` `cf148ee` | `npx vitest run`                                          | 20 files / 305 passed | B1 공개 후 가능 |
| B2: 로컬 작업 트리        | `npm test`                                                | 35 files / 493 passed | B2 공개 후 가능 |
| B2: 검증 Worker           | `npx vitest run --config verify/scripts/vitest.config.ts` | 14 / 14 passed        | B2 공개 후 가능 |

- 실행 로그의 `spike: deliberate failure inside webSocketMessage`는 테스트가 일부러 일으킨 예외다.
- CI(`.github/workflows/ci.yml`): commit `79cd029` 기준 GitHub Actions **성공** ([실행 기록](https://github.com/kimkyutack/durablekit/actions/runs/47732739239)).
  - format, lint, typecheck, build, pack 작업 성공
  - Node 22 / 24 / 26 테스트 작업(`npm test`) 모두 성공
  - CI 로그에서 테스트 개수(493개)를 직접 확인하지는 않았다. 위 표의 493개는 2026-12-07 로컬 실행 결과다.
  - `verify/` 테스트는 CI 대상이 아니다. verify 14개는 로컬 결과만 있다.
- 개발 도구 취약점: `ws` GHSA-37g9-w4hg-h9qr가 miniflare를 통해 들어온다. 개발·테스트 도구에만 해당하고 배포 패키지에는 포함되지 않는다. 상류 수정을 기다리는 중이며, 오늘 다시 확인하지 않았다([PHASE_4_PLAN.md](PHASE_4_PLAN.md) C2/C3, B1).

## 12. 미완료 항목

| 항목                                         | 상태                                                     |
| -------------------------------------------- | -------------------------------------------------------- |
| Cloudflare 실환경 검증                       | 검증 Worker는 로컬 검증까지 완료, 배포하지 않음 [미완료] |
| `verify/` 테스트의 CI 실행                   | CI에 포함되지 않음 [미완료]                              |
| Origin 정책 훅, 구조화된 관측(메트릭·이벤트) | [미완료]                                                 |
| 닫힌 방·원장 정리(저장소 증가 대응)          | [미완료]                                                 |
| heartbeat auto-response 최적화(Slice 4.2c)   | [미완료], 실환경 검증 선행 필요                          |
| 부하·비용 측정                               | [미완료]                                                 |
| 다중 클라이언트 테스트 툴킷, 예제, npm 배포  | [미완료] (Phase 5, Phase 6)                              |

## 13. Cloudflare 실환경 검증 계획

위치 **B2**. 계획 문서: [CLOUDFLARE_VERIFICATION_PLAN.md](CLOUDFLARE_VERIFICATION_PLAN.md), [CLOUDFLARE_VERIFICATION_RUNBOOK.md](CLOUDFLARE_VERIFICATION_RUNBOOK.md), [CLOUDFLARE_VERIFICATION_GATES.md](CLOUDFLARE_VERIFICATION_GATES.md) (초안).

- **검증 Worker** `verify/` [구현][로컬 검증]: staging 전용(workers.dev, preview URL 끔). SDK를 상속한 `VerifySessionRoom`을 쓴다. 1회용 60초 티켓은 URL이 아닌 `Sec-WebSocket-Protocol`로 전달하고, 운영자 토큰은 상수 시간으로 비교한다. 본문은 1 KiB로 제한하고, 비밀값이 없으면 503으로 닫힌다(fail closed). 로그에는 토큰·티켓·resume token을 남기지 않는다. `wrangler deploy --dry-run`은 통과했다(170.67 KiB, gzip 43.22 KiB).
- **검증 항목**: 연결·브로드캐스트·재접속, 유휴 hibernation 후 attachment·세션 유지, alarm 기반 grace 만료, idle 종료, 배포 중 연결 동작.
- **판정 규칙**: hibernation 발생을 최대 3회 시도해도 확인하지 못하면 결과는 Pass도 Fail도 아닌 **Inconclusive**로 기록하고, 공개 베타 진행을 보류한다.
- **비용 통제**: Cloudflare Free 플랜(일일 한도 초과 시 과금 없이 실패), 방 생성 일 500개, 티켓 분당 120개 상한.
- **현재 상태**: 배포하지 않았다. 실환경 결과 데이터는 없다. [미완료]

## 14. 공개 베타 및 로드맵

[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)의 단계 순서를 따른다. 날짜는 정하지 않았다.

| 단계                   | 내용                                                                      | 진입 조건            |
| ---------------------- | ------------------------------------------------------------------------- | -------------------- |
| 현재 (Phase 4 진행 중) | 4.1 / 4.2a / 4.2b 로컬 구현, 실환경 검증 하네스 준비                      | —                    |
| Staging 검증           | 검증 Worker 배포, 게이트 G0–G5 수행                                       | 메인테이너 배포 결정 |
| 공개 베타              | hibernation 검증(G2), 배포 검증(G3), iOS·Android 실기기 검증(G4)          | 게이트 통과          |
| Phase 5                | 테스트 툴킷과 예제                                                        | Phase 4 완료         |
| Phase 6–7              | 릴리스 엔지니어링·OSS 준비(의존성 라이선스 검토, npm 배포), 도입·유지보수 | 배포 결정            |
