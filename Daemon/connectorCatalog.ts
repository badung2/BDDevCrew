import type { CrewConnectorAuthType, CrewConnectorConfig } from '../src/shared/crewPluginProtocol';

type Entry = [id: string, name: string, description: string, icon: string, authType: CrewConnectorAuthType];

function remote(category: string, entries: [...Entry, endpointUrl: string][]): CrewConnectorConfig[] {
  return entries.map(([id, name, description, icon, authType, endpointUrl]) => ({
    id, name, description, icon, authType, endpointUrl, category, mode: 'remote', status: 'not_installed', enabled: false,
  }));
}

function local(category: string, entries: Entry[]): CrewConnectorConfig[] {
  return entries.map(([id, name, description, icon, authType]) => ({
    id, name, description, icon, authType, category, mode: 'local', status: 'not_installed', enabled: false,
  }));
}

export const CONNECTOR_CATALOG: readonly CrewConnectorConfig[] = [
  ...remote('협업 · 생산성', [
    ['github', 'GitHub', 'GitHub 저장소의 이슈·PR·코드를 조회하고 관리합니다.', 'github', 'oauth', 'https://api.githubcopilot.com/mcp/'],
    ['notion', 'Notion', 'Notion 워크스페이스의 페이지와 데이터베이스를 검색하고 편집합니다.', 'notebook', 'oauth', 'https://mcp.notion.com/mcp'],
    ['linear', 'Linear', 'Linear의 이슈와 프로젝트를 조회하고 작업 상태를 관리합니다.', 'list-checks', 'oauth', 'https://mcp.linear.app/mcp'],
    ['figma', 'Figma', 'Figma 디자인 파일의 레이아웃, 컴포넌트와 디자인 토큰을 조회합니다.', 'figma', 'oauth', 'https://mcp.figma.com/mcp'],
    ['atlassian', 'Atlassian (Jira/Confluence)', 'Jira 이슈와 Confluence 문서를 검색하고 관리합니다.', 'layers', 'oauth', 'https://mcp.atlassian.com/v1/sse'],
    ['asana', 'Asana', 'Asana 프로젝트의 작업, 담당자와 마감일을 조회하고 관리합니다.', 'list-todo', 'oauth', 'https://mcp.asana.com/sse'],
    ['monday', 'Monday.com', 'Monday.com 보드의 항목과 작업 상태를 조회하고 갱신합니다.', 'columns-3', 'oauth', 'https://mcp.monday.com/sse'],
    ['miro', 'Miro', 'Miro 보드의 메모와 다이어그램을 조회하고 정리합니다.', 'presentation', 'oauth', 'https://mcp.miro.com/'],
  ]),
  ...remote('개발 · 클라우드 · DB', [
    ['vercel', 'Vercel', 'Vercel 프로젝트의 배포 상태와 실행 로그를 조회합니다.', 'triangle', 'oauth', 'https://mcp.vercel.com/'],
    ['cloudflare', 'Cloudflare', 'Cloudflare 공식 문서에서 Workers 등 제품의 사용법을 검색합니다.', 'cloud', 'oauth', 'https://docs.mcp.cloudflare.com/mcp'],
    ['supabase', 'Supabase', 'Supabase 프로젝트의 데이터베이스와 스키마를 조회하고 관리합니다.', 'database', 'oauth', 'https://mcp.supabase.com/mcp'],
    ['neon', 'Neon', 'Neon PostgreSQL 프로젝트의 브랜치와 데이터베이스를 관리합니다.', 'database', 'oauth', 'https://mcp.neon.tech/mcp'],
    ['sentry', 'Sentry', 'Sentry에 수집된 오류와 이벤트를 검색하고 발생 원인을 조사합니다.', 'bug', 'oauth', 'https://mcp.sentry.dev/mcp'],
    ['netlify', 'Netlify', 'Netlify 사이트의 배포와 프로젝트 설정을 조회하고 관리합니다.', 'rocket', 'oauth', 'https://netlify-mcp.netlify.app/mcp'],
    ['prisma', 'Prisma', 'Prisma Postgres 데이터베이스를 조회하고 관리합니다.', 'database', 'oauth', 'https://mcp.prisma.io/mcp'],
    ['stripe-test', 'Stripe (테스트)', 'Stripe 테스트 환경에서 결제, 고객과 청구 데이터를 다룹니다.', 'credit-card', 'oauth', 'https://mcp.stripe.com/'],
    ['paypal-sandbox', 'PayPal (샌드박스)', 'PayPal 샌드박스에서 주문과 결제 흐름을 테스트합니다.', 'wallet', 'oauth', 'https://mcp.sandbox.paypal.com/mcp'],
    ['hugging-face', 'Hugging Face', 'Hugging Face Hub에서 모델, 데이터셋과 Spaces를 검색합니다.', 'brain', 'oauth', 'https://huggingface.co/mcp'],
  ]),
  ...remote('문서 · 검색 · 분석', [
    ['context7', 'Context7', '라이브러리 버전에 맞는 최신 문서와 코드 예제를 검색합니다.', 'book-open', 'none', 'https://mcp.context7.com/mcp'],
    ['deepwiki', 'DeepWiki', '공개 저장소의 문서에서 코드 구조와 동작에 대한 답을 찾습니다.', 'book-open', 'none', 'https://mcp.deepwiki.com/mcp'],
    ['microsoft-learn', 'Microsoft Learn Docs', 'Microsoft Learn의 공식 기술 문서와 코드 예제를 검색합니다.', 'book-open', 'none', 'https://learn.microsoft.com/api/mcp'],
    ['aws-knowledge', 'AWS Knowledge', 'AWS 공식 문서와 아키텍처 가이드에서 서비스 사용법을 검색합니다.', 'cloud', 'none', 'https://knowledge-mcp.global.api.aws'],
    ['exa', 'Exa', '검색 의도에 맞는 웹 페이지를 찾고 관련 내용을 가져옵니다.', 'search', 'token', 'https://mcp.exa.ai/mcp'],
    ['tavily', 'Tavily', '웹을 검색하고 결과에서 관련 본문을 추출합니다.', 'search', 'token', 'https://mcp.tavily.com/mcp/'],
    ['posthog', 'PostHog', '제품 사용 이벤트와 지표를 조회하고 사용자 행동을 분석합니다.', 'chart-bar', 'oauth', 'https://mcp.posthog.com/mcp'],
    ['apify', 'Apify', 'Apify의 수집 작업을 실행하고 결과 데이터셋을 가져옵니다.', 'bot', 'token', 'https://mcp.apify.com/'],
  ]),
  ...local('Google · MS · 메신저', [
    ['google-drive', 'Google Drive', 'Google Drive의 파일과 폴더를 검색하고 관리합니다.', 'folder', 'oauth'],
    ['gmail', 'Gmail', 'Gmail의 메일을 검색하고 초안을 작성하거나 발송합니다.', 'mail', 'oauth'],
    ['google-calendar', 'Google Calendar', 'Google Calendar에서 일정을 조회하고 회의를 등록합니다.', 'calendar', 'oauth'],
    ['google-docs-sheets', 'Google Docs & Sheets', 'Google 문서의 본문과 스프레드시트의 셀을 읽고 편집합니다.', 'files', 'oauth'],
    ['outlook-onedrive', 'Outlook & OneDrive', 'Outlook의 메일과 일정, OneDrive의 파일을 조회하고 관리합니다.', 'cloud', 'oauth'],
    ['slack', 'Slack', 'Slack 채널의 메시지를 검색하고 새 메시지를 보냅니다.', 'slack', 'token'],
    ['discord', 'Discord', 'Discord 서버의 채널을 조회하고 메시지를 읽거나 보냅니다.', 'message-square', 'token'],
    ['telegram', 'Telegram', 'Telegram 봇을 통해 대화의 메시지를 수신하고 발송합니다.', 'send', 'token'],
  ]),
  ...local('브라우저 · 웹 · 수집', [
    ['playwright', 'Playwright', '브라우저에서 페이지 탐색과 입력을 자동화하고 화면을 캡처합니다.', 'globe', 'none'],
    ['chrome-devtools', 'Chrome DevTools', 'Chrome의 콘솔, 네트워크 요청과 성능 기록을 조사합니다.', 'wrench', 'none'],
    ['puppeteer', 'Puppeteer', 'Chromium을 제어해 페이지를 탐색하고 화면을 캡처합니다.', 'globe', 'none'],
    ['fetch', 'Fetch (웹 본문 추출)', '웹 페이지를 가져와 메뉴나 광고를 제외한 주요 본문을 추출합니다.', 'download', 'none'],
    ['duckduckgo', 'DuckDuckGo Search', 'DuckDuckGo에서 키워드와 관련된 웹 페이지를 검색합니다.', 'search', 'none'],
    ['youtube', 'YouTube 자막·검색', 'YouTube 영상을 검색하고 제공되는 자막을 가져옵니다.', 'video', 'none'],
  ]),
  ...local('파일 · OS · 오피스', [
    ['filesystem', 'Filesystem', '허용된 경로에서 파일과 폴더를 조회하고 관리합니다.', 'folder', 'none'],
    ['git', 'Git (로컬 저장소)', '로컬 Git 저장소의 변경 사항, 커밋 이력과 브랜치를 조회합니다.', 'git-branch', 'none'],
    ['desktop-commander', 'Desktop Commander', '로컬 파일을 편집하고 터미널 작업과 프로세스를 관리합니다.', 'terminal', 'none'],
    ['ripgrep-everything', 'Ripgrep / Everything 검색', '로컬에서 키워드가 포함된 파일 본문이나 일치하는 파일 이름을 빠르게 찾습니다.', 'search', 'none'],
    ['clipboard', 'Clipboard', '시스템 클립보드의 내용을 읽거나 새 내용을 복사합니다.', 'clipboard', 'none'],
    ['screenshot-ocr', 'Screenshot & OCR', '화면을 캡처하고 이미지에서 텍스트를 인식합니다.', 'scan-text', 'none'],
    ['pdf', 'PDF 읽기·변환', 'PDF에서 텍스트를 추출하거나 페이지를 이미지로 변환합니다.', 'file-text', 'none'],
    ['office-documents', 'Office (Word/Excel/PPTX)', 'Word 문서, Excel 시트와 PowerPoint 슬라이드를 읽고 편집합니다.', 'files', 'none'],
    ['obsidian', 'Obsidian (마크다운 노트)', 'Obsidian 보관함의 마크다운 노트를 검색하고 편집합니다.', 'notebook', 'none'],
    ['time-timezone', 'Time & Timezone', '현재 시각을 조회하고 시간대 간 날짜와 시각을 변환합니다.', 'clock', 'none'],
  ]),
  ...local('DB · 메모리 · 추론', [
    ['sqlite', 'SQLite', '로컬 SQLite 파일의 스키마와 저장된 데이터를 조회합니다.', 'database', 'none'],
    ['postgresql', 'PostgreSQL', 'PostgreSQL에 연결해 테이블 구조를 확인하고 SQL 질의를 실행합니다.', 'database', 'token'],
    ['mysql-mssql', 'MySQL / MSSQL', 'MySQL 또는 SQL Server에 연결해 스키마를 확인하고 SQL 질의를 실행합니다.', 'database', 'token'],
    ['redis', 'Redis', 'Redis에 연결해 키의 값과 만료 정보를 조회하고 관리합니다.', 'database', 'token'],
    ['knowledge-graph-memory', 'Knowledge Graph Memory', '개체와 관계를 지식 그래프로 저장하고 관련 정보를 다시 찾습니다.', 'network', 'none'],
    ['sequential-thinking', 'Sequential Thinking', '복잡한 문제를 여러 추론 단계로 나누어 기록하고 수정합니다.', 'brain', 'none'],
  ]),
  ...local('미디어 · 로컬 인프라', [
    ['ffmpeg', 'FFmpeg', '동영상과 오디오를 자르거나 다른 형식으로 변환합니다.', 'film', 'none'],
    ['sharp-imagemagick', 'Sharp / ImageMagick', '이미지의 크기와 형식을 바꾸고 자르거나 합성합니다.', 'image', 'none'],
    ['mermaid-excalidraw', 'Mermaid / Excalidraw', '흐름도와 시스템 구조도를 작성하고 이미지로 내보냅니다.', 'workflow', 'none'],
    ['docker-kubernetes', 'Docker / Kubernetes', '로컬 Docker 컨테이너와 Kubernetes 리소스의 상태와 로그를 확인합니다.', 'container', 'none'],
  ]),
];
