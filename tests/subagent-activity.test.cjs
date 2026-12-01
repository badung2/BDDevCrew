const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const code = buildSync({ stdin: { contents: [
  "export { useChatSessionStore } from './src/plugins/pane-chat/chatStore';",
  "export { collectSubagents } from './src/plugins/pane-chat/subagentModel';",
  "export { delegationActivity } from './src/shared/subagentActivity';",
  "export { mergeRemoteHistory } from './src/plugins/pane-chat/remoteHistory';",
  "export { ClaudePluginBridge } from './electron/plugins/agent-claude/bridge';",
  "export { CodexPluginBridge } from './electron/plugins/agent-codex/bridge';",
  "export { AgyPluginBridge } from './electron/plugins/agent-agy/bridge';",
].join('\n'), resolveDir: root }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron','@anthropic-ai/claude-agent-sdk'] }).outputFiles[0].text;
const mod = { exports: {} };
new Function('require','module','exports',code)(require,mod,mod.exports);
const { useChatSessionStore: store, collectSubagents, delegationActivity, mergeRemoteHistory, ClaudePluginBridge, CodexPluginBridge, AgyPluginBridge } = mod.exports;

test('위임 호출은 시작·완료를 추측하지 않는다', () => {
  assert.equal(delegationActivity('x','Bash',{}),null);
  assert.equal(delegationActivity('x','Agent',{description:'검토',subagent_type:'Explore'}).status,'unknown');
  const agents=collectSubagents([{id:'m',role:'assistant',text:'',createdAt:1,tools:[{id:'a',name:'Agent',argsSummary:'검토',status:'done'}]}]);
  assert.equal(agents[0].status,'unknown');
});
test('Claude 실제 작업 수명과 늦은 진행 이벤트를 처리한다', () => {
  const events=[]; const bridge=Object.create(ClaudePluginBridge.prototype); bridge.emit=e=>events.push(e);
  const worker={tabSessionId:'s',subagents:new Map(),activeBashTails:new Map()};
  bridge.handleSystemMessage(worker,{subtype:'task_started',task_id:'bash',task_type:'local_bash',is_backgrounded:true});
  assert.equal(events.length,0);
  bridge.handleSystemMessage(worker,{subtype:'task_started',task_id:'a',tool_use_id:'t',task_type:'local_agent',description:'검토',subagent_type:'Explore'});
  bridge.handleSystemMessage(worker,{subtype:'task_progress',task_id:'a',last_tool_name:'Read'});
  bridge.handleSystemMessage(worker,{subtype:'task_notification',task_id:'a',status:'completed',summary:'검토 완료'});
  bridge.handleSystemMessage(worker,{subtype:'task_progress',task_id:'a',last_tool_name:'Read'});
  assert.equal(events.filter(e=>e.type==='subagent_update').at(-1).agent.status,'done');
  assert.equal(worker.subagents.get('t').status,'done');
});
test('Claude 백그라운드 도구 반환은 완료로 간주하지 않는다', () => {
  const events=[]; const bridge=Object.create(ClaudePluginBridge.prototype); bridge.emit=e=>events.push(e);
  const worker={tabSessionId:'s',subagents:new Map([['t',{id:'t',toolUseId:'t',name:'Explore',description:'조사',status:'running',updatedAt:1}]])};
  bridge.handleUserMessage(worker,{message:{content:[{type:'tool_result',tool_use_id:'t',content:'launched'}]}});
  assert.equal(events[0].agent.status,'running');
});
test('Antigravity 위임 도구를 공통 이벤트로 전달한다', () => {
  const events=[]; const bridge=Object.create(AgyPluginBridge.prototype); bridge.emit=e=>events.push(e);
  bridge.sessionToTab=new Map([['external','s']]);bridge.tabBindings=new Map([['s',{emittedToolIds:new Set(),delegationCalls:new Map(),inTurn:true}]]);
  bridge.handleSessionUpdate('external',{sessionUpdate:'tool_call',toolCallId:'t',name:'delegate_to_agent',rawInput:{description:'조사'},status:'in_progress'});
  assert.equal(events[0].type,'subagent_update');assert.equal(events[0].agent.status,'running');
  assert.equal(events[1].type,'tool_use');
  bridge.ensureWatcher=()=>{}; bridge.quota={getCachedSnapshot:()=>null};
  bridge.handleSessionUpdate('external',{sessionUpdate:'tool_call_update',toolCallId:'t',status:'completed'});
  assert.equal(events[2].agent.status,'unknown');
});
test('Codex가 보고한 에이전트별 상태만 표시한다', () => {
  const events=[]; const bridge=Object.create(CodexPluginBridge.prototype); bridge.emit=e=>events.push(e);
  bridge.emitCollabAgents('s',{agentsStates:{a:{status:'running'},b:{status:'completed'},c:{status:'errored'},d:{status:'new-status'}}});
  assert.deepEqual(events.map(e=>e.agent.status),['running','done','error','unknown']);
});
test('세션 격리·중복 갱신·과거 기록 병합을 유지한다', () => {
  store.setState({messagesBySession:{}});
  const agent={id:'a',name:'Explore',description:'검토',status:'running',updatedAt:10};
  store.getState().handleAgentEvent({type:'subagent_update',tabSessionId:'s1',agent});
  store.getState().handleAgentEvent({type:'subagent_update',tabSessionId:'s1',agent:{...agent,status:'done',updatedAt:20}});
  store.getState().handleAgentEvent({type:'subagent_update',tabSessionId:'s1',agent:{...agent,updatedAt:5}});
  assert.equal(store.getState().messagesBySession.s2,undefined);
  const messages=store.getState().messagesBySession.s1;
  assert.equal(collectSubagents(messages).length,1);
  assert.equal(collectSubagents(messages)[0].status,'done');
  const saved={...messages[0],subagents:undefined};
  assert.equal(mergeRemoteHistory(messages,[saved])[0].subagents[0].status,'done');
});
