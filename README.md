🚀 초보자용 5분 무료 설치 가이드
코딩을 전혀 몰라도 아래 1단계 → 5단계만 차례대로 따라 하면 나만의 무료 도메인(*.workers.dev)과 독립 데이터베이스(D1)로 대시보드를 바로 사용할 수 있습니다.
다른 사람과 DB를 공유하지 않으므로 내 무료 한도 소진 걱정이나 데이터 섞임이 없습니다.
📋 설치 순서 한눈에 보기
1단계: GitHub에서 내 계정으로 저장소 복사(Fork)
2단계: Cloudflare에서 내 D1 데이터베이스 생성 및 Database ID 복사
3단계: 내 GitHub의 wrangler.toml 파일에 Database ID 입력
4단계: Cloudflare Workers에 연결해 내 전용 도메인 발급
5단계: 접속 후 상단 사용자 매뉴얼 & API 설정에서 내 API 키 저장
🛠️ 단계별 상세 설치 방법
1단계 · GitHub에 내 복사본 만들기 (Fork)
GitHub에 로그인합니다. (계정이 없다면 무료 회원가입)
이 저장소 페이지 오른쪽 상단에 있는 Fork 버튼을 클릭합니다.
Create fork를 눌러 내 GitHub 계정으로 저장소를 복사합니다.
2단계 · Cloudflare에서 나만의 DB 만들기 (D1)
Cloudflare 대시보드에 무료 계정으로 로그인합니다.
왼쪽 메뉴에서 Storage & Databases → D1 SQL Database를 클릭합니다.
Create 버튼을 눌러 새 데이터베이스를 만듭니다.
DB 이름 예시: premarket-scalping-db
생성이 끝나면 화면에 보이는 Database ID를 복사해 둡니다. (예: a1b2c3d4-... 형태)
3단계 · 내 DB ID 연결하기 (wrangler.toml 수정)
1단계에서 복사(Fork)한 내 GitHub 저장소로 이동합니다.
파일 목록에서 wrangler.toml을 클릭해 엽니다.
오른쪽 위 연필 아이콘(Edit this file)을 누릅니다.
파일 아래쪽 YOUR_D1_DATABASE_ID 부분을 지우고, 2단계에서 복사한 내 Database ID를 넣습니다.
[[d1_databases]]
binding = "DB"
database_name = "premarket-scalping-db"
database_id = "여기에-내-Database-ID-붙여넣기"
오른쪽 위 Commit changes... 버튼을 눌러 저장합니다.
4단계 · Cloudflare에 배포해서 내 도메인 받기
Cloudflare 왼쪽 메뉴에서 Workers & Pages → Create를 클릭합니다.
Workers 탭에서 Connect to Git을 선택합니다.
내 GitHub 계정을 연결한 뒤, 방금 수정한 내 저장소(daytrader-us-v2-public)를 선택합니다.
Deploy 버튼을 누르면 자동 빌드가 진행됩니다.
배포가 완료되면 [https://내이름.xxx.workers.dev](https://내이름.xxx.workers.dev) 형태의 나만의 전용 주소가 생성됩니다.
💡 참고: 첫 접속 시 필요한 DB 테이블 5개(market_context, watchlist, trade_signals, timemachine_stats, analytics_logs)가 자동으로 생성되므로 별도의 SQL 작업이 필요 없습니다.
5단계 · 내 API 키 입력하기
4단계에서 받은 내 전용 주소로 접속합니다.
화면 오른쪽 상단의 📘 사용자 매뉴얼 & API 설정 버튼을 클릭합니다.
⚙️ 내 API 키 입력 탭에서 내 API 키를 입력하고 저장하면 바로 사용할 수 있습니다.
입력한 키는 내 브라우저(localStorage)에만 저장됩니다.
🤖 설치가 어렵다면? (AI 1:1 설치 도우미)
혼자 진행하다 막히면 아래 프롬프트를 복사해서 챗지피티(ChatGPT), 제미나이(Gemini), 뮤즈(Muse) 등 사용 중인 AI에 그대로 붙여넣으세요. AI가 한 단계씩 친절하게 안내해 줍니다.
너는 코딩과 개발을 전혀 모르는 완전 초보자를 도와주는 친절한 1:1 설치 전담 튜터야.
나는 지금 GitHub에 올라온 '프리마켓 스켈핑 대시보드(V2.4 공유형)'를 내 계정의 Cloudflare로 가져와서 나만의 전용 도메인과 DB로 무료 배포하고 싶어.

[네가 안내해 줘야 할 전체 설치 순서]
1단계: GitHub 계정 만들기 및 공유받은 저장소 우측 상단 [Fork] 버튼 눌러 내 계정으로 복사하기
2단계: Cloudflare 무료 계정 로그인 -> 왼쪽 메뉴 [Storage & Databases] -> [D1]에서 새 DB 생성하고 'Database ID' 복사하기
3단계: 내 GitHub 저장소로 돌아와서 'wrangler.toml' 파일을 연필(Edit) 버튼으로 수정해 'YOUR_D1_DATABASE_ID' 자리에 방금 복사한 ID를 붙여넣고 Commit(저장)하기
4단계: Cloudflare 왼쪽 메뉴 [Workers & Pages] -> [Create]에서 내 GitHub 저장소를 연결해 배포하고, 나만의 전용 도메인(*.workers.dev) 주소 확인하기
5단계: 발급된 내 도메인에 접속해서 우측 상단 [📘 사용자 매뉴얼 & API 설정] -> [⚙️ 내 API 키 입력] 탭에 Alpaca API Key/Secret(필수)과 한국투자증권 KIS 키(선택)를 발급받아 입력하고 저장하기

[진행 규칙]
1. 한 번에 한 단계씩만 아주 쉽게 설명해 줘.
2. 전문 용어는 괄호로 쉬운 뜻을 덧붙여 줘.
3. 각 단계가 끝나면 완료 여부를 확인하고 다음 단계로 넘어가 줘.
4. 지금 바로 1단계부터 시작해 줘.
🔑 필요한 API 키 발급 주소
구분	서비스	필수 여부	주요 용도	발급 링크
미국 시세	Alpaca	필수	미국 주식 스냅샷, 프리마켓 1분봉, 자동 스캔	회원가입 · API 키 확인
국내 증권	한국투자증권 (KIS)	선택	KIS 실시간 해외주식 분봉 및 NQ/ES 선물 등락률	KIS Developers 포털
알림	Telegram Bot	선택	프리마켓 진입 신호 포착 시 텔레그램 알림	@BotFather · @userinfobot
참고: 한국투자증권(KIS) 키를 입력하지 않아도 Alpaca 분봉 및 ETF(QQQ/SPY) 기준으로 대시보드의 핵심 기능이 정상 작동합니다.
⚡ 프로그램 소개
미국장 프리마켓 스켈핑 대시보드 (V2.4 공유형)는 미국 프리마켓에서 거래량이 붙은 소형·동전주($15 이하) 중 3저항 → 3지지 전환 후 양봉 반등 자리를 포착하고, 20분 시간 손절로 리스크를 통제하는 단기 스켈핑 대시보드입니다.
✨ 주요 기능
🔍 프리마켓 자동 스캔: 프리마켓(20:00 ~ 23:25 KST, 서머타임 자동 보정) 최소 20분봉 이상 종목에서 ±1.0% 내 3저항 → 3지지 → 순수 양봉 반등 패턴과 보조지표(RSI(14) 15~55, 거래량 배수 ≥ 0.7배)를 자동 탐색합니다.
📈 실시간 1분봉 차트 & 저항/지지 가로선: 한국투자증권(KIS) 또는 Alpaca 1분봉 차트 위에서 가로선을 위아래로 직접 드래그해 저항·지지 밀집 가격대와 터치 횟수를 바로 확인할 수 있습니다.
🎲 10,000회 시뮬레이션: 최근 1분봉 데이터를 바탕으로 브라우저에서 1만 회 시뮬레이션을 돌려 종목별 최적의 익절/손절 비율을 추천합니다.
💰 내 체결 기록 & 손익·승률 관리: 체결 내역 자동 연동은 물론 수동 입력·개별 수정·삭제 및 엑셀용 CSV 내보내기를 지원합니다.
🔐 개인별 API 키 관리: API 키는 내 브라우저(localStorage)에만 안전하게 저장되며, 다른 사람과 DB나 무료 한도를 공유하지 않습니다.
📁 폴더 및 파일 구조
daytrader-us-v2-public/
Copy path
wrangler.toml
 Cloudflare Worker + D1 DB + 정적 파일(public) 설정
Copy path
schema.sql
 D1 DB 테이블 구조 참고용 (첫 접속 시 자동 생성됨)
Copy path
README.md
 사용 설명서
Copy path
src/
Copy path
worker.js
 백엔드 서버 (API 연동, 개인 키 헤더 처리, DB 자동 생성)
Copy path
public/
Copy path
index.html
 대시보드 화면 (매뉴얼 및 API 설정 UI 포함)
Copy path
⚠️ 면책 조항
본 프로그램은 개인의 매매 보조 및 데이터 분석을 위한 오픈소스 도구입니다. 특정 종목의 매수·매도를 권유하지 않으며, 모든 투자의 최종 판단과 책임은 사용자 본인에게 있습니다.
