import React from 'react';
import {createRoot} from 'react-dom/client';
import {SubagentPanel} from '../../src/plugins/pane-chat/SubagentPanel';
import '../../src/index.css';
const now=Date.now();
const messages=[{id:'m',role:'assistant' as const,text:'',createdAt:now-65000,subagents:[
{id:'a',toolUseId:'a',name:'Explore',description:'하네스 이벤트 구조 조사',status:'running' as const,activity:'Read로 이벤트 변환을 확인하고 있습니다.',startedAt:now-65000,updatedAt:now},
{id:'b',name:'검토 에이전트',description:'모바일 화면과 접근성 검토',status:'done' as const,activity:'검토 완료',startedAt:now-20000,updatedAt:now},
{id:'c',name:'Codex 서브에이전트',description:'매우 긴 작업 제목과 경로가 모바일 화면을 벗어나지 않는지 확인하는 작업입니다',status:'error' as const,activity:'테스트 명령 실행 실패',updatedAt:now}
],tools:[{id:'read',name:'sub:Read',argsSummary:'src/shared/types.ts',parentToolUseId:'a',status:'done' as const}]}];
createRoot(document.getElementById('root')!).render(<main style={{height:'100%',display:'flex',flexDirection:'column'}}><SubagentPanel messages={messages}/><div style={{padding:24}}>채팅 본문 검증 영역</div></main>);
