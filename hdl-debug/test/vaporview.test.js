'use strict';
// Run: node test/vaporview.test.js -- lib/vaporview.js against a stand-in for VS Code and
// VaporView: the waves group is made below the editors, commands run with the viewer focused
// in that group and give focus back, and VaporView's events reach the session's state.
const assert = require('assert');
const path = require('path');
const { VaporView, VIEW_TYPE } = require('../lib/vaporview');

class TabInputCustom {
    constructor(uri, viewType) {
        this.uri = uri;
        this.viewType = viewType;
    }
}
const uriOf = fsPath => ({ fsPath, toString: () => `file://${fsPath}` });

function fakeVscode() {
    const calls = [];
    const listeners = { marker: [], select: [], tabs: [] };
    const groups = [{ viewColumn: 1, tabs: [] }];
    let activeFile = null;  // VaporView's active document
    const editor = { document: { uri: uriOf('/src/rtl.sv') }, viewColumn: 1, selection: 'sel' };
    const vscode = {
        calls, listeners, groups,
        TabInputCustom,
        ViewColumn: { One: 1, Two: 2 },
        Uri: { file: uriOf },
        extensions: {
            getExtension: () => ({
                activate: async () => ({
                    onDidSetMarker: f => { listeners.marker.push(f); return { dispose() {} }; },
                    onDidSelectSignal: f => { listeners.select.push(f); return { dispose() {} }; },
                }),
            }),
        },
        window: {
            activeTextEditor: editor,
            tabGroups: {
                get all() { return groups; },
                onDidChangeTabs: f => { listeners.tabs.push(f); return { dispose() {} }; },
            },
            showTextDocument: async (doc, opts) => { calls.push(['showTextDocument', doc.uri.fsPath, opts.viewColumn]); activeFile = null; },
            createTerminal: opts => { calls.push(['createTerminal', opts.location.viewColumn]); return { show() {} }; },
        },
        commands: {
            executeCommand: async (id, ...args) => {
                calls.push([id, ...args]);
                if (id === 'vscode.setEditorLayout') groups.push({ viewColumn: 2, tabs: [] });
                if (id === 'vscode.openWith') {
                    const [uri, viewType, opts] = args;
                    const group = groups.find(g => g.viewColumn === opts.viewColumn);
                    if (!group.tabs.length) group.tabs.push({ input: new TabInputCustom(uri, viewType), group });
                    if (!opts.preserveFocus) activeFile = uri.fsPath;
                }
                if (id === 'waveformViewer.getViewerState') return activeFile ? { fileName: activeFile } : undefined;
                return undefined;
            },
        },
    };
    return vscode;
}

(async () => {
    const vscode = fakeVscode();
    const wave = path.join(__dirname, '..', 'examples', 'counter', 'wave.vcd');
    const v = new VaporView(wave, { vscode });
    let exited = false;
    v.on('exit', () => { exited = true; });
    await v.open();

    // One editor group: the waves get a new group below it, holding the viewer
    const layout = vscode.calls.find(c => c[0] === 'vscode.setEditorLayout');
    assert.strictEqual(layout[1].orientation, 1);
    const open = vscode.calls.find(c => c[0] === 'vscode.openWith');
    assert.strictEqual(open[2], VIEW_TYPE);
    assert.strictEqual(open[3].viewColumn, 2);
    assert.deepStrictEqual(await v.timeUnit(), 'ps');
    assert.ok((await v.facNames()).includes('tb.dut.u_cnt1.count'));

    // A command focuses the viewer in its own group, then gives focus back to the editor
    vscode.calls.length = 0;
    await v.addSignals(['tb.dut.c0', 'tb.dut.c1']);
    const ids = vscode.calls.map(c => c[0]);
    assert.ok(!ids.includes('vscode.setEditorLayout'));
    assert.strictEqual(vscode.calls.filter(c => c[0] === 'vscode.openWith').length, 1);
    assert.ok(vscode.calls.filter(c => c[0] === 'vscode.openWith').every(c => c[3].viewColumn === 2));
    const adds = vscode.calls.filter(c => c[0] === 'waveformViewer.addVariable').map(c => c[1].instancePath);
    assert.deepStrictEqual(adds, ['tb.dut.c0', 'tb.dut.c1']);
    assert.ok(ids.indexOf('waveformViewer.addVariable') > ids.indexOf('vscode.openWith'));
    assert.deepStrictEqual(vscode.calls[vscode.calls.length - 1], ['showTextDocument', '/src/rtl.sv', 1]);

    // VaporView's marker, in its display unit, becomes dump ticks; selections are followed
    const uri = v.uri.toString();
    vscode.listeners.marker.forEach(f => f({ uri, time: 0.12, units: 'ns' }));
    vscode.listeners.select.forEach(f => f({ uri, instancePath: ['tb.dut.wrap'], netlistId: [3], source: 'viewer' }));
    vscode.listeners.marker.forEach(f => f({ uri: 'file:///other.vcd', time: 5, units: 'ns' }));
    assert.deepStrictEqual(await v.poll(), { marker: 120, highlighted: ['tb.dut.wrap'] });

    // Values and change times come from the dump
    assert.deepStrictEqual(await v.changesAt(120, ['tb.dut.u_cnt1.count']), [{ time: 115, value: '0x05' }]);
    assert.deepStrictEqual(await v.valuesAt(120, ['tb.dut.u_cnt1.count', 'nope']), ['0x05', '']);

    // A terminal opens as a tab of the waves group
    await v.openTerminal();
    assert.deepStrictEqual(vscode.calls[vscode.calls.length - 1], ['createTerminal', 2]);

    // Closing the viewer's tab ends the session
    const tab = vscode.groups[1].tabs.pop();
    vscode.listeners.tabs.forEach(f => f({ closed: [tab], opened: [], changed: [] }));
    assert.ok(exited);
    assert.ok(!v.alive);
    console.log('PASS');
})().catch(e => {
    console.error(e);
    process.exit(1);
});
