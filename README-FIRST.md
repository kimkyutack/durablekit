# DurableKit — Claude Code 시작 패키지

이 패키지는 Cloudflare Workers + SQLite-backed Durable Objects 전용 TypeScript 실시간 SDK를 Claude Code로 개발하기 위한 프로젝트 지침이다.

## 사용 순서

1. GitHub에서 `kimkyutack/durablekit` 저장소를 만들거나 로컬에 빈 프로젝트 폴더를 준비한다.
2. 이 패키지의 파일을 프로젝트 루트에 복사한다.
3. Claude Code를 프로젝트 루트에서 실행한다.
4. `prompts/BOOTSTRAP.md`의 내용을 Claude에게 전달한다.
5. Claude가 먼저 저장소와 현재 환경을 점검하고 Phase 0부터 구현하게 한다.

## 중요한 개발 원칙

- Claude Code가 기본 구현 에이전트다. Codex 구독/유료 기능은 전제하지 않는다.
- `AGENTS.md`가 에이전트 공통 규칙의 원본이며, `CLAUDE.md`는 이를 읽도록 연결한다.
- Cloudflare 전용으로 범위를 제한한다. Node.js 런타임 호환성은 초기 목표가 아니다.
- 첫 릴리스부터 여러 패키지로 쪼개지 않는다. 공개 API와 의존성 경계가 안정될 때까지 단일 패키지 + 명시적 subpath exports를 우선한다.
- 자동화는 자율적으로 진행하되, 배포·게시·데이터 삭제·권한 변경·비용 발생·비밀정보 사용은 반드시 사용자 승인 후 수행한다.
- AI가 작성한 코드도 테스트, 타입 검사, 보안 검토를 통과해야 한다.
- 이 문서에 적힌 명령이나 API 사용법이 현재 설치된 Cloudflare/Claude 버전과 다르면 공식 문서를 확인하고 근거를 남긴다.

## 현재 결정된 제품 범위

- 제품: DurableKit
- 설명: TypeScript toolkit for real-time multiplayer applications on Cloudflare Workers and Durable Objects
- 주요 기능: room lifecycle, WebSocket sessions, authoritative room state, reconnect/resume, message validation, idempotent commands, test utilities
- 저장소: SQLite-backed Durable Objects
- WebSocket: Hibernation API를 기본 경로로 채택
- 초기 배포: 사용자의 Cloudflare 계정에 직접 배포하지 않고 로컬/preview 검증부터 수행
- 라이선스: **Apache License 2.0 (SPDX: `Apache-2.0`)로 확정, 2026-12-07 적용.** 저작권자는 KimKyu Tack이다. 전문은 루트 [LICENSE](LICENSE), 안내는 [README의 License 절](README.md#license)을 따른다.
  - 초기 검토 단계에서는 MIT를 초안으로 제안했으나(문구: "MIT 초안. 실제 파일 생성 전 프로젝트 소유권 및 모든 코드/의존성 라이선스 검토"), 이 제안은 최종 채택되지 않았다. 현재 적용 라이선스는 MIT가 아니다.
  - 외부 의존성은 각자의 라이선스를 따른다. 의존성 라이선스 검토는 릴리스 준비 단계(IMPLEMENTATION_PLAN Phase 6)에서 수행한다.
