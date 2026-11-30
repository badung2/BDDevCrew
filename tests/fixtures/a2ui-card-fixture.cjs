const assert = require('node:assert/strict');
const fs = require('node:fs');
const version = 'v0.9.1';
const surfaceId = 'weather';
const data = [
  { version, createSurface: { surfaceId, catalogId: 'https://a2ui.org/specification/v0_9_1/catalogs/basic/catalog.json' } },
  { version, updateComponents: { surfaceId, components: [
    { id:'root', component:'Card', child:'tabs' },
    { id:'tabs', component:'Tabs', tabs:[{ title:'Summary', child:'summary' },{ title:'Choose day', child:'form' }] },
    { id:'summary', component:'Text', text:'A2UI weather fixture', variant:'h3' },
    { id:'form', component:'Column', children:['city','units','date','details','send'] },
    { id:'city', component:'TextField', label:'City', value:{ path:'/city' } },
    { id:'units', component:'ChoicePicker', label:'Units', value:{ path:'/units' }, options:[{ label:'Celsius', value:'C' },{ label:'Fahrenheit', value:'F' }] },
    { id:'date', component:'DateTimeInput', enableDate:true, value:{path:'/date'} },
    { id:'details', component:'Modal', trigger:'open', content:'detailText' },
    { id:'open', component:'Button', child:'openText' },
    { id:'openText', component:'Text', text:'Show local details' },
    { id:'detailText', component:'Text', text:'Dialog is local' },
    { id:'send', component:'Button', child:'sendText', action:{ event:{ name:'forecast_details', context:{ city:{path:'/city'}, units:{path:'/units'}, date:{path:'/date'} } } } },
    { id:'sendText', component:'Text', text:'Show forecast' },
  ] } },
  { version, updateDataModel: { surfaceId, value:{city:'Seoul',units:['C'],date:'2026-11-29',secret:'not shared'} } },
];
const attack = structuredClone(data);
for (const entry of attack) for (const key of ['createSurface','updateComponents','updateDataModel']) if(entry[key]) entry[key].surfaceId='invalid';
attack[1].updateComponents.components.find(x=>x.id==='send').action={functionCall:'forbidden_tool'};
const promptSource = fs.readFileSync(require('node:path').join(__dirname,'../../src/shared/a2uiUserPrompt.ts'),'utf8');
const prompt = JSON.parse(promptSource.split('export const A2UI_USER_PROMPT = ')[1].trim().slice(0,-1));
const exactExamples = [...prompt.matchAll(/```a2ui[\s\S]*?```/g)].map(match=>match[0]).join('\n\n');
const answer = 'Plain Markdown remains.\n\n<a2ui-json>'+JSON.stringify(data)+'</a2ui-json>\n\n<a2ui-json>'+JSON.stringify(attack)+'</a2ui-json>\n\n'+exactExamples;
const card = '[aria-label="A2UI 응답"]';
const until = async (fn) => {
  for(let tries=0;tries<35;tries++) {
    const result=await fn();
    if(result) return result;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error('A2UI fixture condition timed out');
};
async function verify(p, mockExternalSessionId, logs) {
  const readCalls = () => logs().split(/\r?\n/).filter(m=>m.startsWith('A2UI_TEST_CAPTURE ')).map(m=>JSON.parse(m.slice('A2UI_TEST_CAPTURE '.length)));
  assert.ok(logs().includes('A2UI_TEST_STUB_READY'),'fixture refuses to click without an isolated daemon stub');
  const evalJS = p.evalJS;
  const closeSettings = 'document.querySelector('+JSON.stringify('button[title="닫기 (Esc)"]')+')';
  await evalJS(closeSettings+'?.click();true');
  await until(()=>evalJS('!'+closeSettings));
  const find = (selector) => `document.querySelector(${JSON.stringify(selector ? card+' '+selector : card)})`;
  const send = `[...${find('')}.querySelectorAll('button')].find(e=>e.textContent.trim()==='Show forecast')`;
  const tab = `[...${find('[role=tablist]')}.querySelectorAll('button')].find(e=>e.textContent.trim()==='Choose day')`;
  const details = `[...${find('')}.querySelectorAll('button')].find(e=>e.textContent.trim()==='Show local details')`;
  assert.equal(await evalJS('document.querySelectorAll('+JSON.stringify(card)+').length'),3);
  const text = await evalJS('document.body.innerText');
  assert.match(text,/Plain Markdown remains/);
  assert.match(text,/OCI 서버 현황/);
  assert.match(text,/앱 소프트 리사이클/);
  assert.ok(await evalJS("[...document.querySelectorAll('pre code')].some(e=>e.textContent.includes('forbidden_tool'))"));
  assert.equal(await evalJS(`${tab}.getAttribute('aria-selected')`),'false');
  await evalJS(`${tab}.click();true`);
  await until(()=>evalJS(`${tab}.getAttribute('aria-selected')==='true'`));
  await evalJS(`${details}.click();true`);
  assert.match(await evalJS(find('dialog[open]')+'.innerText'),/Dialog is local/);
  await evalJS(find('dialog[open] button')+'.click();true');
  const field = (type, selector, value) => evalJS(`(()=>{const x=${find(selector)}; Object.getOwnPropertyDescriptor(${type}.prototype,'value').set.call(x,${JSON.stringify(value)});x.dispatchEvent(new Event('input',{bubbles:true}));x.dispatchEvent(new Event('change',{bubbles:true}));return x.value;})()`);
  assert.equal(await field('HTMLInputElement','input[aria-label=City]','Busan'),'Busan');
  assert.equal(await field('HTMLSelectElement','select','F'),'F');
  assert.equal(await field('HTMLInputElement','input[type=date]','2026-11-30'),'2026-11-30');
  assert.equal(readCalls().length,0,'tab, modal, and input edits stay local');
  await until(()=>evalJS(`Boolean(${send} && !(${send}).disabled)`));
  await evalJS(`(${send}).click();true`);
  assert.equal(readCalls().length,0,'a synthetic click cannot send');
  if(process.env.BDDEVCREW_A2UI_TEST_PNG) {
    const screenshot=await p.cdp('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(process.env.BDDEVCREW_A2UI_TEST_PNG,Buffer.from(screenshot.data,'base64'));
  }
  const rect=await evalJS(`(()=>{const x=${send};x.scrollIntoView({block:'center'});const b=x.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()`);
  assert.equal(await evalJS(`Boolean(document.elementFromPoint(${rect.x},${rect.y})?.closest('button') === (${send}))`),true,'submit button is actually visible and under cursor');
  for(const type of ['mousePressed','mouseReleased']) await p.cdp('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...rect});
  const [call]=await until(async()=>{const calls=readCalls();return calls.length && calls});
  assert.equal(call.method,'agent-claude:prompt.send');
  assert.equal(call.payload.externalSessionId,mockExternalSessionId);
  const action = JSON.parse(call.payload.prompt.split('\n').at(-1));
  assert.equal(action.version,version);
  assert.equal(action.action.surfaceId,surfaceId);
  assert.equal(action.action.sourceComponentId,'send');
  assert.equal(action.action.name,'forecast_details');
  assert.deepEqual(action.action.context,{city:'Busan',units:['F'],date:'2026-11-30'});
  assert.equal(readCalls().length,1);
  console.log('PASS Windows A2UI: historical rendering, tabs, modal, input, date, selection, deliberate click, rejection, and same Claude session; no live inference');
}
module.exports={answer,verify};
