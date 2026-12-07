# Cloudflare 검증 실행 절차 (RUNBOOK)

- 상태: **초안 rev4 (메인테이너 최종 검토 대기)**
- 작성일: 2026-12-04
- 관련 문서: [PLAN](CLOUDFLARE_VERIFICATION_PLAN.md) · [GATES](CLOUDFLARE_VERIFICATION_GATES.md)
- 갱신: 2026-12-07 — 구현 현황 반영. **Cloudflare에 배포한 적이 없고, 실환경 검증 결과는 아직 없다.**

**승인 상태**

| 항목                           | 상태                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------- |
| 문서 보완                      | rev4에서 완료                                                                |
| 문서 최종 승인                 | **미승인**                                                                   |
| `verify/` 구현                 | 1단계(최소 Worker)만 구현·로컬 검증 (2026-12-07). 나머지는 미구현 (PLAN 2.0) |
| Cloudflare 로그인, secret 등록 | **미승인**                                                                   |
| Cloudflare 배포                | **미승인**                                                                   |
| production 접근                | **금지**                                                                     |

> 각 단계는 해당 게이트의 승인을 받은 뒤에만 실행한다.
> 명령에 있는 `<…>`는 실행하는 사람이 채운다.
> 비밀값은 화면에 출력하지 않고 어디에도 기록하지 않는다.

## 보안 경계 (모든 단계에 적용)

**`VERIFY_TOKEN`**

- Node 러너 프로세스의 환경변수나 신뢰된 운영 환경에만 둔다.
- 셸 history, 파일, `.dev.vars`, 저장소, 브라우저 어디에도 남기지 않는다.

**브라우저 참조 클라이언트**

- `VERIFY_TOKEN`을 절대 받지 않는다.
- 러너가 인증된 상태에서 발급한 1회용 ticket만 받는다.
  - 유효기간은 60초다.
  - room과 participant에 바인딩된다.

**ticket 소모**

- 서버의 `VerifyControl`이 원자적으로 1회만 소모되게 처리한다.
- 이미 발급된 ticket은 러너를 멈춰도 만료 시각(최대 60초)까지 사용될 수 있다.

**로그**

- Worker, 러너, 프록시, 애플리케이션 로그 어디에도 **URL query 전체를 기록하지 않는다.**
- Authorization 헤더, ticket, resume token, `dk:hello` payload, participant `data`도 기록하지 않는다.
- 모바일 로그에는 token 값 대신 `tokenAvailable`과 `ticketAvailable` 여부만 남긴다.

**SDK alarm**

- 검증 Room은 SDK `alarm()`을 override하지 않으며, `super.alarm()` 계측도 하지 않는다.
- SDK alarm의 실행 시각과 슬롯은 관측 대상이 아니다.
- 만료 결과는 `leave`/`disconnect` 로그와 클라이언트 close 수신 시각으로 간접 측정한다.

## R0. 준비 (로컬, 원격 영향 없음)

1. `verify/` 구현이 끝났는지 확인한다. 그다음 `npm test`, `npx vitest run --config verify/scripts/vitest.config.ts`, `wrangler deploy --dry-run --config verify/wrangler.jsonc`를 실행한다. `--dry-run`은 배포하지 않는다.
2. 검증 Worker 단위 테스트가 통과해야 한다. 확인할 항목은 다음과 같다.
   - 인증 없는 요청을 거부한다.
   - ticket은 1회만 쓸 수 있고, 바인딩이 맞지 않으면 거부한다.
   - 같은 ticket으로 동시에 2번 요청하면 1번만 성공한다.
   - room 이름 제한이 동작한다.
   - 로그 redaction이 동작한다 (경로만 기록, query·헤더 제외).
   - 브라우저 페이지 번들에 `VERIFY_TOKEN`을 참조하는 코드가 없다.
   - SDK를 상속한 검증 Room에 `alarm` 메서드 정의가 없다 (`AlarmProbe`만 `alarm()`을 갖는다).
3. 러너 설정을 준비한다. `.dev.vars`는 쓰지 않고 셸 환경변수만 쓴다.
   - `VERIFY_TOKEN`은 32자 이상 새 난수로 만든다(예: `openssl rand -base64 32`). 저장소의 `test-only-placeholder-…`는 공개된 로컬 테스트 값이므로 **실제 secret으로 쓰지 않는다**. `test-only-`로 시작하는 토큰은 배포된 Worker에서 503으로 거부된다(테스트 전용 바인딩 `VERIFY_ALLOW_TEST_TOKEN`은 `wrangler.jsonc`에 넣지 않는다).
4. 계정 정보를 확인하고 기록한다. 이 정보는 G0 결정에 반영한다.
   - 계정 플랜(Free/Paid)과 현재 CPU 제한 (Free 10 ms 기준 [D], 실행 직전에 다시 확인)
   - spending limit
   - Workers Logs 단가와 보존 기간

## R1. 로그인과 secret (G1 승인 후)

1. `npx wrangler login`을 실행한다. 브라우저 승인은 사람이 직접 한다.
2. `npx wrangler whoami`로 대상 계정을 확인한다. 이 출력은 보고서에 넣지 않는다.
3. `npx wrangler secret put VERIFY_TOKEN --config verify/wrangler.jsonc`를 실행한다. 값은 대화형으로 입력한다.

## R2. 첫 배포와 smoke test (G1)

1. `npx wrangler deploy --config verify/wrangler.jsonc`를 실행한다 (`VERIFY_VERSION=v1`, 기본 모드).
2. smoke test를 진행한다. 다음 결과가 모두 나와야 한다.

   ```bash
   VERIFY_URL=https://durablekit-verify-staging.<subdomain>.workers.dev VERIFY_TOKEN=<secret> node --experimental-strip-types verify/scripts/smoke.ts
   ```

   - `verify/scripts/smoke.ts`는 `vrf-smoke-<time>` room 하나를 만들고 끝에 닫는다. 토큰·ticket·resume token은 출력하지 않는다.
   - 셸 기록에 secret이 남지 않도록 환경변수는 대화형으로 읽어 들이는 방식을 권장한다.

   | 요청                   | 기대 결과           |
   | ---------------------- | ------------------- |
   | 인증 없음              | 401                 |
   | 잘못된 room 이름       | 400                 |
   | 정상 ticket            | WebSocket 연결 성공 |
   | 같은 ticket 재사용     | 거부                |
   | 연결 후 `probe:whoami` | 응답                |

3. 로그 수집을 시작한다.

   ```bash
   npx wrangler tail --config verify/wrangler.jsonc --format json > verify/logs/<run-id>.jsonl
   ```

   - `verify/logs/`와 `verify/runs/`는 `verify/.gitignore`로 git에서 제외된다. 저장소 루트의 `logs/`는 제외되지 않으므로 쓰지 않는다.
   - `wrangler tail`은 사후 이벤트와 오류를 모으는 용도다. hibernatable WebSocket 관련 로그는 연결이 끝날 때까지 늦게 올 수 있다.
   - 시간 측정과 실시간 진행 상태는 러너가 따로 저장한다 (`verify/runs/<run-id>.jsonl`: 클라이언트 수신 시각과 `serverT`).
   - 수집하는 이벤트는 `ctor`, `join`, `disconnect`, `leave`, `error`, `probe`, 그리고 `AlarmProbe`의 `probe-alarm`이다. SDK 경로의 `alarm` 이벤트는 없다.

4. redaction을 확인한다. 두 로그 파일에서 다음 패턴을 검색해 결과가 0건이어야 한다.
   - `Authorization`
   - `dk-ticket.` (ticket을 담는 subprotocol 접두어)
   - resume token 패턴

## R3. V-I1, V-I2 실행 (G2)

**실행 명령**

```bash
node verify/runner.mjs <test-id>
```

> **미구현 (2026-12-07)**: `verify/runner.mjs`는 아직 없다. 현재 구현은 R2 smoke test까지만 지원한다 (PLAN 2.0).

- `<test-id>`: `i1-1 | i1-2 | i1-4 | i1-5 | i1-6 | i1-8 | i2-1 | i2-2 | i2-3 | i2-4 | i2-5 | i2-6`
- I1-3(반복 lifecycle 중복 이벤트 관찰)은 24시간 동안 백그라운드로 실행한다.
- I1-8 (b)는 R4의 D1-1 중에 함께 관측한다.
- 테스트별 Room class, idle, grace, 연결 수, 소요 시간은 PLAN 2.4의 표를 따른다.

**I1-1, I1-4의 만료 지연**

- `leave(expired)` 로그의 `t`에서 `expiresAt`을 뺀 값으로 간접 측정한다.
- SDK alarm의 실행 시각은 기록하지 않는다. 관측할 수 없기 때문이다.

**I1-5**

- 실제 소켓 300개를 50개씩 연결한다. 연결이 끝나면 `probe:whoami`를 한꺼번에 보내고 자연 만료를 기다린다.
- `probe:busy`는 쓰지 않는다.
- 실측하는 것은 다음 세 가지뿐이다.
  - 만료 결과
  - 누락과 중복
  - 연결 종료 분포
- 같은 `t`로 묶이는 그룹의 크기는 보조 관찰로만 기록한다.
- 결과에는 항상 **"256 cap·F1: CF 재현 불가 → 로컬 I25·F1 증거"**를 명시한다.

**I1-6**

- SDK를 상속하지 않는 `AlarmProbe`만 사용한다.

**I2-2**

- `AlarmProbe`로 다음 세 경우를 각각 따로 실행하고 따로 기록한다.
  - (a1) 예약만 된 상태
  - (a2) handler가 실행 중인 상태
  - (a3) 실행이 끝난 뒤
- (b)~(e)는 PLAN 6장의 표를 따른다.

**I2-5**

- `VerifySessionRoom`(idle 끔)에서 실행한다. 관찰 시간은 30초다.

**I2-6**

- PLAN 6장의 7단계 절차(두 라운드)를 따른다.
- 라운드별로 다음을 기록한다.
  - `U0`, `U1`, `U2`
  - 연결 유지 여부
  - 수신 seq와 순서
- 1~7단계 전체(두 라운드)를 1회 시도로 본다. 최대 3회까지 시도한다. 매 시도는 새 연결로 1단계부터 다시 시작한다.
- 판정은 PLAN 6장 I2-6의 결과 판정표를 따른다.
  - **Pass**: 한 시도에서 두 라운드 모두 hibernation이 확인되고, 전달 결과가 정상이다.
  - **Fail**: hibernation이 확인된 라운드에서 누락, 순서 뒤바뀜, 연결 끊김 중 하나라도 발생했다. 확인되면 즉시 중단한다.
  - **Inconclusive**: 3회 시도 모두 두 라운드에서 hibernation이 확인되지 않았다.
- hibernation이 확인되지 않은 라운드는 성공 횟수에 넣지 않는다.
- 결과가 Inconclusive이면 다음을 따른다.
  - 보고서에 "I2-6: Inconclusive (판정 불가) — Cloudflare Hibernation 검증 미완료"라고 적는다.
  - G2를 Pass로 보고하지 않는다.
  - 추가 시도, 대체 방법, 생략 중 어느 것도 러너나 엔지니어가 임의로 결정하지 않는다. 이후 처리는 GATES 1장의 절차를 따른다.

**집계**

```bash
node verify/report.mjs verify/runs/<run-id>.jsonl verify/logs/<run-id>.jsonl
```

> **미구현 (2026-12-07)**: `verify/report.mjs`는 아직 없다.

출력 항목:

- 표본 수 n, 만료 미발생 건수, p50, p95, 최대 지연, 개별 원본 (p99는 보조 지표)
- participant별 lifecycle 이벤트 수
- hibernation 판정 기록
  - 이전 UUID와 새 UUID
  - 연결 유지 여부
  - 깨어난 뒤 첫 메시지의 성공 여부
  - 마지막 활동 시각
  - probe 시각

## R4. V-D1 (G3, G3R)

모든 그룹은 `VerifySessionRoom`(idle 끔, grace 60초)을 쓴다. 총 23명이다.

**D1-1 (G3)**

1. 그룹 H, A, G를 구성한다.
2. `VERIFY_VERSION=v2`로 바꾸고, **flag 없이** 기본 deferred 모드로 배포한다.
3. 10분 동안 관측한다. I1-8 (b)도 이때 함께 관측한다.
4. 집계한다.
   - 연결 유지 여부, close code, callback 순서, resume 시점은 **관측값**으로 기록한다.
   - 이 값들을 플랫폼 보장인 것처럼 서술하지 않는다.

**D1-2**

- D1-1과 동시에 실행한다. A 그룹이 고정 ID로 idempotent 요청을 다시 보낸다.

**D1-R (G3R, 별도 승인)**

1. 그룹을 다시 구성한다.
2. `VERIFY_VERSION=v3`로 바꾸고 `--durable-objects-code-update-mode immediate`로 배포한다.
3. 10분 동안 관측한다.
4. 이후 배포는 기본 모드로 되돌린다.

## R5. V-M1 (G4)

PLAN 12장의 결정 사항(U-1)을 따른다.

1. 운영자 기기에서 Node 러너의 ticket 중계를 시작한다.
   - **LAN 안에서만** 연다. 외부에 공개되는 relay는 만들지 않는다.
   - 페어링 코드를 요구한다.
   - 테스트 기기만 접근할 수 있게 제한한다.
   - 중계 응답에는 `VERIFY_TOKEN`이 들어가지 않는다.
2. 실기기에서 참조 페이지를 열고 페어링한다. room은 `VerifyIdle30Room`과 `VerifyIdle90Room`을 쓴다.
3. 테스트 ID별로 수동 절차를 진행한다(M1-1~M1-8).
   - 페이지 유지, reload, 프로세스 종료를 구분해서 기록한다.
   - `tokenAvailable`과 `ticketAvailable`을 기록한다.
4. M1-5 (Wi-Fi ↔ LTE)
   - LTE 구간에서 ticket을 받지 못하면 `ticketAvailable: false`로 기록한다. 이 경우는 SDK resume 실패로 세지 않는다.
   - Wi-Fi로 돌아온 뒤 새 ticket으로 재연결하는 과정을 판정한다.
     - 복귀 후 10초 안에 재연결되어야 한다.
     - grace 안이면 `resumed: true`가 나와야 한다.
5. 결과는 화면 녹화와 러너 로그로 남긴다.

## R6. 중단 절차

즉시 효과가 나는 조치와, 재배포나 설정 변경을 거쳐야 효과가 나는 조치를 구분한다.

| 순서 | 조치                                                                                                                    | 효과 시점                                             | 승인                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------- |
| 1    | 러너를 멈추고 새 클라이언트의 연결 시도를 중단한다 (러너 프로세스 종료, 모바일 ticket 중계 종료)                        | **즉시**. 단, 이미 발급된 ticket은 무효가 되지 않는다 | 불필요                        |
| 2    | 가능한 범위에서 기존 WebSocket 클라이언트를 종료한다 (러너에서 close, 실기기에서 페이지 닫기)                           | 즉시. 단, 서버 쪽 grace와 만료 처리는 계속된다        | 불필요                        |
| 3    | Worker의 새 요청을 차단한다. `VERIFY_ENABLED=0`으로 바꾼 뒤 **재배포해야 적용된다**. 즉시 동작하는 kill switch가 아니다 | 재배포 이후                                           | **별도 승인** (배포)          |
| 4    | Cloudflare Access로 차단한다. **미리 준비해 둔 Access 정책이 있을 때만** 쓸 수 있다                                     | 설정 변경 이후                                        | **별도 승인** (대시보드 변경) |
| 5    | 원인을 기록하고, 해당 게이트를 실패로 판정한다                                                                          | —                                                     | —                             |

**주의 사항**

- **이미 발급된 ticket**
  - 러너를 멈춰도 이미 발급된 ticket은 즉시 무효가 되지 않는다.
  - ticket 유효기간은 60초다. 그 안에 이미 받은 ticket은 쓰일 수 있다.
- **1·2번만으로는 신규 연결이 막히지 않는다**
  - 러너와 모바일 중계를 종료해도 공개 Worker로 들어오는 모든 신규 연결이 차단되지는 않는다.
  - 3번이나 4번이 적용되기 전까지 방어 수단은 PLAN 3장의 인증과 할당량뿐이다.
- **즉시 차단이 필요한 경우**
  - 미리 준비해 둔 Cloudflare Access 정책(4번)을 쓰거나, 별도로 승인받은 재배포 절차(3번)를 거쳐야 한다.
  - 재배포와 Access 설정 변경은 모두 별도 승인 대상이다.

## R7. 정리 (G5 승인)

1. 모든 `vrf-*` room에 `POST /v/rooms/<room>/close`를 호출한다. `vrf-probe-*`는 같은 경로가 `AlarmProbe`의 알람을 취소하고 기록을 지운다 (`POST /v/probes/<name>/reset`과 같다).
2. `wrangler tail`을 종료하고, 로그를 보관할지 폐기할지 결정한다. 보관한다면 redaction 재검사를 통과한 것만 보관한다.
3. `npx wrangler delete --config verify/wrangler.jsonc`를 실행한다. 되돌릴 수 없으므로 별도 승인이 필요하다.
4. secret 잔존 여부를 확인한다.
   - Worker를 삭제한다고 secret이 함께 제거된다고 가정하지 않는다.
   - 삭제 후 대시보드에서 `VERIFY_TOKEN`이 남아 있는지 확인하고, 남아 있으면 제거한다.
   - 제거는 별도 승인이 필요하다.
5. 러너 기기에서 `VERIFY_TOKEN` 환경변수를 제거하고, 셸 history에 남은 것이 없는지 확인한다.
6. Cloudflare Access를 설정했다면 그 정책을 정리한다. 대시보드 변경이므로 승인이 필요하다.
