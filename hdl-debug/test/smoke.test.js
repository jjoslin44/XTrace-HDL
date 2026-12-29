'use strict';
// Run: node test/smoke.test.js — loads extension.js against a stub of the vscode API
const assert = require('assert');
const Module = require('module');
const path = require('path');

const registered = {};
const views = {};
class Emitter { constructor() { this.l = []; this.event = f => this.l.push(f); } fire(x) { this.l.forEach(f => f(x)); } }
const disp = { dispose() {} };
const vscode = {
    EventEmitter: Emitter,
    TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    MarkdownString: class { constructor() { this.value = ''; } appendMarkdown(s) { this.value += s; } appendText(s) { this.value += s; } },
    Hover: class { constructor(md) { this.contents = md; } },
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Range: class { constructor(a, b) { this.start = a; this.end = b; } },
    Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
    Uri: { file: f => ({ fsPath: f }) },
    StatusBarAlignment: { Left: 1 }, ProgressLocation: { Window: 10 }, ConfigurationTarget: { Global: 1 },
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
    window: {
        createOutputChannel: () => ({ appendLine: m => console.log('  [out]', m), dispose() {} }),
        createTextEditorDecorationType: () => disp,
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createTreeView: (id, o) => { views[id] = o.treeDataProvider; return { dispose() {} }; },
        onDidChangeVisibleTextEditors: () => disp, onDidChangeTextEditorVisibleRanges: () => disp,
        visibleTextEditors: [], withProgress: (o, f) => f(),
        showErrorMessage: m => { throw new Error('showErrorMessage: ' + m); },
        setStatusBarMessage: () => {},
    },
    workspace: {
        findFiles: async () => [],
        getConfiguration: () => ({ get: k => ({ verilatorPath: 'verilator', inlineValues: true, followWaveSelection: true })[k] }),
    },
    commands: { registerCommand: (id, f) => { registered[id] = f; return disp; }, executeCommand: async () => {} },
    languages: { registerHoverProvider: (s, p) => { vscode._hover = p; return disp; } },
};
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : origLoad.call(this, req, ...rest); };

const ext = require('../extension');
const ctx = { subscriptions: [] };
ext.activate(ctx);
const session = ctx.subscriptions[0];

(async () => {
    const pkgCommands = require('../package.json').contributes.commands.map(c => c.command);
    for (const c of pkgCommands) assert.ok(registered[c], `command not registered: ${c}`);

    await session.loadProject(path.join(__dirname, '..', 'examples', 'counter', 'hdl-debug.json'));
    const h = views['hdlDebug.hierarchy'];
    const rootEl = h.getChildren()[0];
    assert.strictEqual(h.getTreeItem(rootEl).label, 'tb');
    const dutEl = h.getChildren(rootEl)[0];
    assert.deepStrictEqual(h.getChildren(dutEl).map(e => h.getTreeItem(e).label), ['u_cnt0', 'u_cnt1']);

    const cnt1 = session.db.instances.get('tb.dut.u_cnt1');
    session.setScope(cnt1);
    const sv = views['hdlDebug.signals'];
    const sigs = sv.getChildren().map(e => sv.getTreeItem(e));
    console.log('signals:', sigs.map(i => `${i.label} ${i.description}`).join(' | '));
    assert.strictEqual(sigs[0].label, 'clk');

    // Trace drivers of count through the views, down two levels (no waves: structure only)
    const count = session.db.findVar(cnt1, 'count');
    const tv = views['hdlDebug.trace'];
    session.traceView = { };
    await tv.show(cnt1, count, 'drivers', undefined);
    const [root] = await tv.getChildren();
    const entries = await tv.getChildren(root);
    let nextEl;
    for (const e of entries) for (const n of await tv.getChildren(e)) if (n.var.name === 'next') nextEl = n;
    const lvl2 = await tv.getChildren(nextEl);
    console.log('next is driven by:', lvl2.map(e => tv.getTreeItem(e).label));
    assert.deepStrictEqual(lvl2.map(e => tv.getTreeItem(e).label), ['output u_add.sum']);

    // With waves (the viewer stood in for by the dump reader): a timed trace at t=120
    const { readWaveData } = require('../lib/wavedata');
    const { WaveMap } = require('../lib/wavemap');
    const vcd = await readWaveData(path.join(__dirname, '..', 'examples', 'counter', 'wave.vcd'));
    session.waves = { alive: true, changesAt: async (t, names) => names.map(n => vcd.at(n, t)), dispose() {} };
    session.waveMap = new WaveMap(session.db, vcd.facNames());
    session.marker = 120;
    session.timeUnit = 'ps';
    await session.traceSignal({ inst: cnt1, var: count }, 'drivers');
    const [troot] = await tv.getChildren();
    console.log('root:', tv.getTreeItem(troot).label, tv.getTreeItem(troot).description);
    assert.ok(/= h05 since 115ps/.test(tv.getTreeItem(troot).description));
    const tentries = await tv.getChildren(troot);
    const items = tentries.map(e => tv.getTreeItem(e));
    console.log('entries:', items.map(i => `${i.label} [${i.description}]`).join(' | '));
    assert.ok(/active/.test(items[0].description) && /rtl.sv:19/.test(items[0].description) && /inputs @114ps/.test(items[0].description));
    assert.ok(/inactive/.test(items[1].description));
    const inputs = await tv.getChildren(tentries[0]);
    const nextNode = inputs.find(n => n.var.name === 'next');
    console.log('next:', tv.getTreeItem(nextNode).description);
    assert.ok(/= h05/.test(tv.getTreeItem(nextNode).description));
    // Step back: next is the adder's output, active, then its input a = count = 4 at 114
    const [sumEntry] = await tv.getChildren(nextNode);
    const [sum] = await tv.getChildren(sumEntry);
    const [aEntry] = await tv.getChildren(sum);
    const [a] = await tv.getChildren(aEntry);
    const aItem = tv.getTreeItem(a);
    console.log('step back to:', `${a.inst.path}.${a.var.name}`, aItem.description);
    assert.strictEqual(`${a.inst.path}.${a.var.name}`, 'tb.dut.u_cnt1.u_add.a');
    session.waves = null;

    // Hover on 'count' in counter's source
    const file = cnt1.module.loc.file;
    const lines = require('fs').readFileSync(file, 'utf8').split('\n');
    const lineNo = lines.findIndex(l => l.includes('count <= next'));
    const col = lines[lineNo].indexOf('count');
    const doc = {
        uri: { fsPath: file },
        getWordRangeAtPosition: () => ({ s: col }),
        getText: () => 'count',
    };
    const hov = vscode._hover.provideHover(doc, { line: lineNo, character: col });
    console.log('hover:', hov.contents.value.replace(/\n/g, ' '));
    assert.ok(/tb\.dut\.u_cnt1\.count/.test(hov.contents.value) && /drivers: 2/.test(hov.contents.value));
    session.dispose();
    console.log('PASS');
})().catch(e => { console.error(e); session.dispose(); process.exit(1); });
