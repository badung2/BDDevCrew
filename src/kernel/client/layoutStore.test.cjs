const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const result = buildSync({ stdin: {
  contents: 'export { useLayoutStore } from "./layoutStore"; export { useSlotRegistry } from "./slotRegistry";',
  resolveDir: __dirname,
}, bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false });
const api = { exports: {} };
new Function('module', 'exports', 'require', result.outputFiles[0].text)(api, api.exports, require);
const { useLayoutStore, useSlotRegistry } = api.exports;

for (const [paneType, explicitGroup] of [['chat', false], ['terminal', true]]) {
  test('restores a left workspace for ' + paneType + ' after the last chat closes', async () => {
    useSlotRegistry.setState({ paneTypes: {
      [paneType]: { type: paneType, createDefaultState: (state) => ({ title: paneType, state }) },
    } });
    const chat = { id: 'chat', paneType: 'chat', state: {} };
    const monitor = { id: 'monitor', paneType: 'subagent-activity', state: { parentSessionId: 'session' } };
    const left = { type: 'leaf', groupId: 'grp-main' };
    const right = { type: 'leaf', groupId: 'right' };
    useLayoutStore.setState({ layout: { type: 'split', id: 'split', dir: 'h', ratio: 0.7, a: left, b: right },
      groups: { 'grp-main': { id: 'grp-main', activeTabId: chat.id, tabs: [chat] }, right: { id: 'right', activeTabId: monitor.id, tabs: [monitor] } }, focusedGroupId: 'grp-main' });
    await useLayoutStore.getState().closeTab('grp-main', chat.id);
    const collapsed = useLayoutStore.getState();
    assert.deepEqual(collapsed.layout, right);
    const init = { cwd: 'project' };
    const tabId = explicitGroup ? collapsed.addTabToGroup('right', paneType, init) : collapsed.openTab(paneType, init);
    const restored = useLayoutStore.getState();
    assert.equal(restored.layout.dir, 'h');
    assert.equal(restored.layout.ratio, 0.7);
    assert.deepEqual(restored.layout.b, right);
    assert.deepEqual(restored.groups.right.tabs, [monitor]);
    assert.equal(restored.focusedGroupId, restored.layout.a.groupId);
    assert.equal(restored.groups[restored.focusedGroupId].activeTabId, tabId);
    assert.deepEqual(restored.groups[restored.focusedGroupId].tabs[0].state, init);
  });
}
