# 알바 에이전트 PROGRESS (`worker/`)

기존 `job_radar_pipeline.py`, `docs/`, `.github/`(대사관/사무직 레이더)는 **그대로 보존**. 새 시스템은 `worker/`에 별도 구현.

## 구조
Cloudflare Worker(Cron 1분) + D1 + 정적 PWA. GitHub Actions 미사용.
`src/rules.js`(조건·파싱) · `src/sources/*`(사이트별 모듈) · `src/scan.js`(수집·변경감지·알림큐·헬스) · `src/api.js` · `public/`(PWA)

## 상태
| 기능 | 상태 |
|---|---|
| 알바몬 수집(/jobs 목록·상세, robots 허용) | ✅ 실데이터 검증(96건 수집) |
| 조건 필터(이동시간·주간·지급일·직종/제외 키워드) | ✅ 설정 화면에서 변경, 즉시 재판정 |
| 신규/변경/재모집 감지, 중복 제거, 마감 처리 | ✅ 테스트 통과 |
| Telegram 알림(중복방지·지수 백오프 재시도) | ✅ 모의 서버 테스트 / ⚠ 실제 Bot 전송은 미검증(이 환경에서 api.telegram.org 차단) |
| 지원: 지원페이지 링크·문자양식·복사·전화·상태기록 | ✅ (실제 지원은 사용자가 직접 제출) |
| 응답대기 알림, 출근 전 알림, 근무확정(수동만), 달력, 겹침 감지 | ✅ 테스트 통과 |
| 헬스: 사이트별 마지막 정상/실패원인, 락, 연속실패 알림 | ✅ |
| Cloudflare 실배포 | ❌ 미실시(계정 필요, 아래 절차) |
| 알바천국(alba.co.kr `/job/` robots 허용) | ⏳ 미구현(다음 작업) |
| 고용24 공식 OpenAPI | ⏳ 인증키(기업회원 신청) 필요, 키 없으면 "미구성" 표시 |
| 당근알바 | ❌ robots가 자동 접근 차단 |
| 더다온·쿠팡·컬리 | ❓ 이 환경 네트워크에서 접근 불가라 미조사. 알바몬에 쿠팡 단기 공고 다수 포함(상하차류는 기본 제외) |
| PWA 푸시 | ❌ 미구현(Telegram만) |
| 이동시간 | 직선거리 기반 **추정**(UI에 추정 표기). 정확한 대중교통 시간은 ODsay 등 키 필요 |

## 실행/배포
```
cd worker && npm i && npm test           # 16개 테스트
node test/live.mjs                       # 실제 알바몬 데이터로 파이프라인 점검(curl 필요)
npx wrangler login
npx wrangler d1 create alba              # 출력된 database_id를 wrangler.toml에 입력
npm run db:init
npx wrangler secret put APP_TOKEN        # 웹 접속 토큰(긴 임의 문자열)
npx wrangler secret put TELEGRAM_BOT_TOKEN   # @BotFather
npx wrangler secret put TELEGRAM_CHAT_ID     # 봇에게 말 건 뒤 getUpdates로 확인
npm run deploy
```
배포 후 사이트 접속 → 토큰 입력 → 설정/상태 탭에서 "테스트 알림" 확인 → 폰 홈 화면에 추가(PWA).

## 환경변수(시크릿)
`APP_TOKEN`(필수) · `TELEGRAM_BOT_TOKEN` · `TELEGRAM_CHAT_ID` · 선택 `WORK24_API_KEY`. 저장소에는 올리지 않음(.dev.vars는 gitignore).

## 알려진 한계 / 다음 작업
1. 실배포 후 Telegram 실전송·cron 1분 동작 확인.
2. 알바천국 소스 모듈, 고용24 API 연동.
3. 무료 플랜 D1/subrequest 한도 내 설계(틱당 fetch 약 5회, 상세 재확인 4건). 실사용 후 조정.
4. Worker 자체가 죽으면 스스로 알릴 수 없음 → `/api/ping`을 외부 무료 모니터(UptimeRobot 등)에 등록 권장.
5. "마감" 감지: 상세 재확인(10분 주기, 후보 4건/틱) + 근무일 경과. 목록에서 사라진 것만으로는 마감 처리하지 않음.
