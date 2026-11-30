// CHROMIUM=/path/to/chromium node scripts/a2ui-renderer-smoke.cjs
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { build } = require('esbuild');
const WebSocket = require('ws');
const root = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw Error('Timed out verifying browser state');
}

(async () => {
  const fixture = await build({
    stdin: { resolveDir: root, loader: 'tsx', sourcefile: 'a2ui-smoke.tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { AssistantTurnView } from './src/plugins/pane-chat/AssistantTurnView';
      import { A2UI_VERSION as version, A2UI_CATALOG_ID as catalogId } from './src/shared/a2ui';
      const nodes = [
        {id:'root', component:'Card', child:'col'},
        {id:'col', component:'Column', children:['row','divide','button']},
        {id:'row', component:'Row', children:['title','literal']},
        {id:'title', component:'Text', text:'Widget Title', variant:'h3'},
        {id:'literal', component:'Text', text:'<img src="/trap-literal"> [link](/trap-markdown) <script>window.scriptRan = 1</script>'},
        {id:'divide', component:'Divider'},
        {id:'button', component:'Button', child:'buttonlabel'},
        {id:'buttonlabel', component:'Text', text:'Never submit'},
      ];
      const delimiter = String.fromCharCode(96).repeat(3);
      const fence = (components, surfaceId) => [
        '\\n\\n' + delimiter + 'a2ui',
        JSON.stringify({version, createSurface:{surfaceId,catalogId}}),
        JSON.stringify({version, updateComponents:{surfaceId,components}}),
        delimiter + '\\n\\n'
      ].join('\\n');
      const tag = (components, surfaceId) => '<a2ui-json>' + JSON.stringify([
        {version, createSurface:{surfaceId,catalogId}},
        {version, updateComponents:{surfaceId,components}},
      ]) + '</a2ui-json>';
      const complete = 'A **normal** paragraph\\n\\n' + tag(nodes,'valid') + '\\n\\nafter the UI';
      const malformedImage = 'Keep unsupported component as source\\n\\n' + tag([{id:'root',component:'Image',url:'/trap-image'}],'invalid');
      const malformedAction = 'Keep action source' + fence([{id:'root',component:'Button',child:'label',action:{name:'execute'}},{id:'label',component:'Text',text:'No action'}],'action');
      const incomplete = 'A partial widget\\n\\n' + tag(nodes,'incomplete').replace('</a2ui-json>', '');
      const turn = (id, text, extra = {}) => <section id={id} key={id}><AssistantTurnView
        transcriptView="normal" message={{id, text, role:'assistant', createdAt:0, ...extra}} /></section>;
      createRoot(document.getElementById('root')).render(<React.StrictMode>
        {turn('good', complete)}
        {turn('another', 'Second panel' + fence(nodes,'valid'))}
        {turn('malformed', malformedImage)}
        {turn('action', malformedAction)}
        {turn('incomplete', incomplete)}
        {turn('streaming', complete, {streaming:true})}
        {turn('user', complete, {role:'user'})}
      </React.StrictMode>);
    ` },
    target: 'es2022', bundle: true, platform: 'browser', jsx: 'automatic', write: false,
  });
  const trapped = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/trap')) { trapped.push(req.url); return res.writeHead(200).end(); }
    if (req.url === '/bundle.js') return res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(fixture.outputFiles[0].contents);
    if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<!doctype html><div id="root"></div><script src="/bundle.js"></script>');
    res.writeHead(404).end();
  });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-a2ui-renderer-'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const entry = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = spawn(process.env.CHROMIUM || 'chromium', ['--headless', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + temp, entry],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket, browserErrors = '';
  try {
    browser.stderr.on('data', (data) => { browserErrors += String(data); });
    const port = (await until(() => {
      if (browser.exitCode !== null) throw Error(browserErrors);
      return browserErrors.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
    }))[1];
    const url = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
      .find((target) => target.url === entry)?.webSocketDebuggerUrl);
    socket = new WebSocket(url);
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const replies = new Map(), browserConsole = [];
    let sequence = 0;
    socket.on('message', (data) => {
      const msg = JSON.parse(String(data));
      const reply = replies.get(msg.id);
      if (reply) { replies.delete(msg.id); msg.error ? reply.reject(Error(msg.error.message)) : reply.resolve(msg.result); }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        browserConsole.push(msg.params.args.map((arg) => arg.value ?? arg.description).join(' '));
      }
    });
    function call(method, params = {}) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        replies.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    }
    const evaluate = async (expression) => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description);
      return result.result.value;
    };

    await call('Runtime.enable');
    try {
      await until(() => evaluate('document.querySelector("#good h3")?.textContent === "Widget Title"'));
    } catch (error) {
      console.error(await evaluate('document.body.innerText'), browserConsole);
      throw error;
    }

    assert.equal(await evaluate('document.querySelector("#another h3").textContent'), 'Widget Title');
    assert.equal(await evaluate('document.querySelector("#good strong").textContent'), 'normal');
    assert.equal(await evaluate('document.querySelector("#good").innerText.includes("after the UI")'), true);
    assert.equal(await evaluate('document.querySelector("#good [role=button]").getAttribute("aria-disabled")'), 'true');
    assert.equal(await evaluate('document.querySelector("#good [role=button]").textContent.trim()'), 'Never submit');
    assert.equal(await evaluate('document.querySelectorAll("#good a, #good img, #good script, #good input, #good form").length'), 0);
    assert.equal(await evaluate('document.getElementById("good").innerText.includes("<img src=")'), true);
    assert.equal(await evaluate('Boolean(window.scriptRan)'), false);
    assert.equal(await evaluate('document.querySelectorAll("#malformed h3, #action h3, #incomplete h3, #streaming h3, #user h3").length'), 0);
    for (const id of ['malformed', 'action', 'incomplete', 'streaming', 'user']) {
      assert.ok(await evaluate('Boolean(document.querySelector("#' + id + ' code.language-a2ui"))'), 'Missing raw code fallback: ' + id);
    }
    for (const id of ['malformed', 'incomplete', 'streaming', 'user']) {
      assert.ok(await evaluate('document.querySelector("#' + id + ' code.language-a2ui").textContent.startsWith("<a2ui-json>")'), 'Missing literal tag: ' + id);
    }
    await sleep(250);
    assert.deepEqual(trapped, []);
    console.log('PASS: upstream React A2UI renderer, literal-only widgets, inert action, historical output, safe text fallback and zero fixture network');
  } finally {
    socket?.terminate();
    if (browser.exitCode === null) {
      const exit = new Promise((resolve) => browser.once('exit', resolve));
      browser.kill();
      await Promise.race([exit, sleep(3000)]);
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
