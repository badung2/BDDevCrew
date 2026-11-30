# A2UI 렌더러 출처 및 지원 범위

- [Google A2UI 공식 React 렌더러](https://a2ui.org/renderers/)와 [공식 소스 저장소](https://github.com/a2ui-project/a2ui)의 npm 배포본 `@a2ui/react@0.16.1`, `@a2ui/web_core@0.16.1`을 사용한다. 패키지의 v0.9 진입점은 v0.9.1 프로토콜을 처리한다.
- 두 버전은 고정한다. `package-lock.json`이 npm 배포 파일의 무결성을 검증한다. Apache-2.0 및 실제 번들에 들어가는 간접 의존성 고지는 `public/third-party/A2UI-NOTICES.txt`에 있다. Vite가 배포용 `dist/third-party/`에 복사한다.
- Crew의 렌더러는 공식 렌더러를 사용하되 자체 읽기 전용 카탈로그를 등록한다. 완결된 응답의 유효한 공식 `<a2ui-json>` 블록 또는 이전 `a2ui` 코드 블록만 해당된다. `Text`는 마크다운이나 HTML이 아닌 문자로 표시한다. `Card`, `Row`, `Column`, `Divider`와 비활성 `Button`을 지원한다. 외부 자원, 입력, 동작 전송, 동적 데이터 바인딩은 지원하지 않는다.
- 기존 및 새 어시스턴트 응답에 같은 표시 규칙을 쓴다. 옵션은 표시를 끄지 않으며 다음 요청에 A2UI 안내를 담을지 결정한다. 유효하지 않거나 지원하지 않는 데이터는 원래 응답에 남는다.
