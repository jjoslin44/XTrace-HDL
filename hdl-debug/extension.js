'use strict';
// HDL Debug: design hierarchy, driver/load tracing, and cross-probing between source and
// GTKWave, for designs Verilator can read.  See README.md.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { buildDesign } = require('./lib/designdb');
const { GtkWave } = require('./lib/gtkwave');
const { VaporView, isInstalled: vaporViewInstalled, VIEW_TYPE: VAPORVIEW_TYPE } = require('./lib/vaporview');
const { WaveMap } = require('./lib/wavemap');
const { analyzeDrivers, analyzeLoads } = require('./lib/activedriver');

const POLL_MS = 300;
const MAX_INLINE_PER_LINE = 5;

let state;  // The session, from activate()

function activate(context) {
    state = new Session(context);
    context.subscriptions.push(state);
    // Load the design right away if the workspace describes exactly one
    vscode.workspace.findFiles('**/hdl-debug.json', '**/node_modules/**', 2).then(files => {
        if (files.length === 1) state.loadProject(files[0].fsPath);
    });
}

function deactivate() {
    if (state) state.dispose();
}

// ------------------------------------------------------------------------------------------

class Session {
    constructor(context) {
        this.context = context;
        this.output = vscode.window.createOutputChannel('HDL Debug');
        this.project = null;  // { file, root, top, sources, args, wave, verilator }
        this.db = null;
        this.scope = null;  // Instance the editor commands and inline values refer to
        this.waves = null;
        this.waveMap = null;
        this.marker = -1;  // GTKWave cursor time, -1 when unset
        this.highlighted = [];
        this.values = new Map();  // wave name -> value at the marker, for the scope's signals
        this.polling = false;

        this.hierarchy = new HierarchyProvider(this);
        this.signals = new SignalsProvider(this);
        this.trace = new TraceProvider(this);
        this.decoration = vscode.window.createTextEditorDecorationType({
            after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 2em', fontStyle: 'italic' },
        });
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
        this.status.command = 'hdlDebug.chooseScope';

        const c = (id, fn) => vscode.commands.registerCommand(id, (...a) => this._guard(() => fn(...a)));
        const selector = [{ scheme: 'file', pattern: '**/*.{sv,svh,v,vh}' }];
        this.disposables = [
            this.output, this.decoration, this.status,
            vscode.window.createTreeView('hdlDebug.hierarchy', { treeDataProvider: this.hierarchy, showCollapseAll: true }),
            vscode.window.createTreeView('hdlDebug.signals', { treeDataProvider: this.signals }),
            this.traceView = vscode.window.createTreeView('hdlDebug.trace', { treeDataProvider: this.trace, showCollapseAll: true }),
            c('hdlDebug.loadDesign', () => this.pickProject()),
            c('hdlDebug.reloadDesign', () => this.project && this.loadProject(this.project.file)),
            c('hdlDebug.openWaves', () => this.openWaves()),
            c('hdlDebug.reloadWaves', () => this.reloadWaves()),
            c('hdlDebug.terminalBesideWaves', () => this.terminalBesideWaves()),
            c('hdlDebug.toggleWavesMaximized', () => this.toggleWavesMaximized()),
            c('hdlDebug.addToWaves', item => this.addToWaves(item)),
            c('hdlDebug.traceDrivers', item => this.traceSignal(item, 'drivers')),
            c('hdlDebug.traceLoads', item => this.traceSignal(item, 'loads')),
            c('hdlDebug.setScope', item => this.setScope(item.inst, true)),
            c('hdlDebug.chooseScope', () => this.chooseScope()),
            c('hdlDebug.addInstanceSignals', item => this.addInstanceSignals(item.inst)),
            c('hdlDebug.toggleInlineValues', () => this.toggleInlineValues()),
            c('hdlDebug.retrace', () => this.trace.retrace()),
            c('hdlDebug.showTimeInWaves', item => this.showTimeInWaves(item)),
            c('hdlDebug.openLocation', loc => this.openLocation(loc)),
            c('hdlDebug.selectInstance', inst => this.selectInstance(inst)),
            vscode.languages.registerHoverProvider(selector, { provideHover: (d, p) => this.hover(d, p) }),
            vscode.window.onDidChangeVisibleTextEditors(() => this.updateDecorations()),
            vscode.window.onDidChangeTextEditorVisibleRanges(() => this.updateDecorations()),
        ];
        this.pollTimer = setInterval(() => this.poll(), POLL_MS);
    }

    dispose() {
        clearInterval(this.pollTimer);
        if (this.waves) this.waves.dispose();
        this.disposables.forEach(d => d.dispose());
    }

    log(msg) {
        this.output.appendLine(msg);
    }

    async _guard(fn) {
        try {
            await fn();
        } catch (e) {
            this.log(String(e.stack || e));
            vscode.window.showErrorMessage(`HDL Debug: ${e.message}`);
        }
    }

    // ---------------------------------------------------------------- design

    async pickProject() {
        const files = await vscode.workspace.findFiles('**/hdl-debug.json', '**/node_modules/**');
        if (!files.length) {
            const create = 'Create hdl-debug.json';
            const pick = await vscode.window.showInformationMessage(
                'No hdl-debug.json in this workspace. It names the top module, the sources and the waveform.', create);
            if (pick === create) await this.createProjectFile();
            return;
        }
        let file = files[0].fsPath;
        if (files.length > 1) {
            const pick = await vscode.window.showQuickPick(
                files.map(f => ({ label: vscode.workspace.asRelativePath(f), file: f.fsPath })),
                { placeHolder: 'Design to load' });
            if (!pick) return;
            file = pick.file;
        }
        await this.loadProject(file);
    }

    async createProjectFile() {
        const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
        if (!folder) throw new Error('Open a folder first');
        const sources = (await vscode.workspace.findFiles('**/*.{sv,v}', '**/{node_modules,obj_dir,.hdl-debug}/**', 200))
            .map(f => path.relative(folder.uri.fsPath, f.fsPath)).sort();
        const file = path.join(folder.uri.fsPath, 'hdl-debug.json');
        const template = {
            top: 'top_module_name',
            sources,
            args: [],
            wave: 'wave.vcd',
            verilator: vscode.workspace.getConfiguration('hdlDebug').get('verilatorPath'),
        };
        fs.writeFileSync(file, JSON.stringify(template, null, 2) + '\n');
        await vscode.window.showTextDocument(vscode.Uri.file(file));
        vscode.window.showInformationMessage('Set "top" and check "sources", then run HDL Debug: Load Design.');
    }

    async loadProject(file) {
        const json = JSON.parse(fs.readFileSync(file, 'utf8'));
        const root = path.dirname(file);
        const project = {
            file,
            root,
            top: json.top,
            sources: json.sources || [],
            args: (json.args || []).concat(json.filelist ? ['-f', json.filelist] : []),
            wave: json.wave ? path.resolve(root, json.wave) : null,
            verilator: json.verilator || vscode.workspace.getConfiguration('hdlDebug').get('verilatorPath'),
        };
        const db = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: 'HDL Debug: reading design' },
            () => buildDesign(project));
        if (!db.top) throw new Error('Verilator found no top module');
        const oldScope = this.scope && this.scope.path;
        this.project = project;
        this.db = db;
        this.scope = db.instances.get(oldScope) || db.top;
        if (this.waves) await this._mapWaves();
        vscode.commands.executeCommand('setContext', 'hdlDebug.designLoaded', true);
        this.log(`Loaded ${file}: ${db.instances.size} instances of ${db.modules.size} modules`);
        this.hierarchy.refresh();
        this.trace.clear();
        this.scopeChanged();
    }

    _requireDesign() {
        if (!this.db) throw new Error('No design loaded. Run HDL Debug: Load Design.');
    }

    // ---------------------------------------------------------------- scope

    setScope(inst, reveal = false) {
        if (!inst || inst === this.scope) return;
        this.scope = inst;
        this.scopeChanged();
        if (reveal) this.openLocation(inst.module.loc);
    }

    scopeChanged() {
        this.hierarchy.refresh();
        this.signals.refresh();
        this.status.text = `$(target) ${this.scope.path}` + (this.marker >= 0 ? `  $(watch) ${this.marker}${this.timeUnit || ''}` : '');
        this.status.tooltip = 'HDL Debug scope (click to change)';
        this.status.show();
        this.refreshValues();
    }

    async chooseScope() {
        this._requireDesign();
        const pick = await vscode.window.showQuickPick(
            [...this.db.instances.values()].map(i => ({ label: i.path, description: i.module.origName, inst: i })),
            { placeHolder: 'Scope for source commands and inline values', matchOnDescription: true });
        if (pick) this.setScope(pick.inst, true);
    }

    selectInstance(inst) {
        this.setScope(inst);
        // Show the module's source, at the instance's own declaration when it has one
        this.openLocation(inst.module.loc);
    }

    // The instance and signal under the editor's cursor, choosing the scope's instance of the
    // module there, else the module's first instance (which becomes the scope)
    resolveAtCursor() {
        this._requireDesign();
        const editor = vscode.window.activeTextEditor;
        if (!editor) throw new Error('No active editor');
        const doc = editor.document;
        const range = doc.getWordRangeAtPosition(editor.selection.active, /[A-Za-z_][A-Za-z0-9_$]*/);
        if (!range) throw new Error('No signal name under the cursor');
        const word = doc.getText(range);
        const inst = this.instanceForLine(doc.uri.fsPath, editor.selection.active.line + 1);
        if (!inst) throw new Error('This file holds no module of the loaded design');
        // An instance name selects that instance
        const child = inst.children.find(c => c.name === word);
        if (child) return { inst: child, var: null };
        const v = this.db.findVar(inst, word);
        if (!v) throw new Error(`'${word}' is not a signal of ${inst.path}`);
        return { inst, var: v };
    }

    instanceForLine(file, line) {
        const mod = this.db.moduleAt(realpath(file), line);
        if (!mod) return null;
        if (this.scope && this.scope.module.origName === mod.origName) return this.scope;
        const inst = this.db.instancesOf(mod.origName)[0];
        if (inst) {
            this.setScope(inst);
            vscode.window.setStatusBarMessage(`HDL Debug: scope ${inst.path}`, 3000);
        }
        return inst;
    }

    // Accepts a tree item ({inst, var}), or takes the signal under the cursor
    _signalArg(item) {
        if (item && item.inst && item.var) return item;
        const s = this.resolveAtCursor();
        if (!s.var) throw new Error(`${s.inst.path} is an instance; choose one of its signals`);
        return s;
    }

    // ---------------------------------------------------------------- tracing

    async traceSignal(item, direction) {
        const s = this._signalArg(item);
        // With waves open, at the time of the item traced from, or else of the cursor
        const time = item && item.time !== undefined ? item.time : this.traceTime();
        await this.trace.show(s.inst, s.var, direction, time);
        vscode.commands.executeCommand('hdlDebug.trace.focus');
    }

    // The time to trace at: GTKWave's cursor, or undefined without waves (structure only)
    traceTime() {
        return this.waves && this.waves.alive && this.waveMap && this.marker >= 0 ? this.marker : undefined;
    }

    // query.at for lib/activedriver.js, from GTKWave
    get waveQuery() {
        return {
            at: async (sigs, t) => {
                if (!sigs.length) return [];
                const names = sigs.map(sg => (this.waveMap ? this.waveMap.waveName(sg.inst, sg.var) : null));
                const present = names.filter(Boolean);
                const vals = present.length ? await this.waves.changesAt(t, present) : [];
                let k = 0;
                return names.map(n => (n ? vals[k++] : null));
            },
        };
    }

    async showTimeInWaves(item) {
        await this._requireWaves();
        const name = this.waveMap.waveName(item.inst, item.var);
        if (name) {
            await this.waves.addSignals([name]);
            await this.waves.highlight([name]);
            this.highlighted = [name];
        }
        const t = item.changeTime !== undefined ? item.changeTime : item.time;
        if (t !== undefined) await this.waves.setMarker(t);
        await this.waves.present();
    }

    // ---------------------------------------------------------------- source

    async openLocation(loc, { preserveFocus = false } = {}) {
        if (!loc || !loc.file || !fs.existsSync(loc.file)) return;
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(loc.file));
        const pos = new vscode.Position(Math.max(0, loc.line - 1), Math.max(0, loc.col - 1));
        const end = loc.endLine === loc.line ? new vscode.Position(pos.line, Math.max(pos.character, loc.endCol - 1)) : pos;
        const editor = await vscode.window.showTextDocument(doc, { preserveFocus, preview: true });
        editor.selection = new vscode.Selection(pos, end);
        editor.revealRange(new vscode.Range(pos, end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    hover(doc, position) {
        if (!this.db) return null;
        const range = doc.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_$]*/);
        if (!range) return null;
        const mod = this.db.moduleAt(realpath(doc.uri.fsPath), position.line + 1);
        if (!mod) return null;
        const inst = this.scope && this.scope.module.origName === mod.origName ? this.scope
            : this.db.instancesOf(mod.origName)[0];
        const v = inst && this.db.findVar(inst, doc.getText(range));
        if (!v) return null;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**${inst.path}.${v.name}**  \n`);
        md.appendText(`${v.direction !== 'NONE' ? v.direction.toLowerCase() + ' ' : ''}${v.dtype || v.kind}`);
        const wn = this.waveMap && this.waveMap.waveName(inst, v);
        if (wn && this.marker >= 0 && inst === this.scope && this.values.has(wn)) {
            md.appendMarkdown(`  \nvalue at ${this.marker}${this.timeUnit || ''}: \`${this.values.get(wn)}\``);
        }
        md.appendMarkdown(`  \ndrivers: ${this.db.drivers(inst, v).length} · loads: ${this.db.loads(inst, v).length}`);
        return new vscode.Hover(md, range);
    }

    // ---------------------------------------------------------------- waves

    async openWaves() {
        this._requireDesign();
        if (this.waves && this.waves.alive) {
            await this.waves.present();
            return;
        }
        let wave = this.project.wave;
        if (!wave || !fs.existsSync(wave)) {
            const picked = await vscode.window.showOpenDialog({
                defaultUri: vscode.Uri.file(this.project.root),
                filters: { Waveforms: ['vcd', 'fst', 'ghw', 'lxt', 'lxt2', 'vzt'] },
                title: wave ? `${path.basename(wave)} not found; choose a waveform` : 'Choose a waveform',
            });
            if (!picked) return;
            wave = picked[0].fsPath;
        }
        const cfg = vscode.workspace.getConfiguration('hdlDebug');
        const viewer = this.waveViewer();
        let waves;
        if (viewer === 'vaporview') {
            waves = new VaporView(wave, { vscode, log: m => this.log(m), fst2vcd: cfg.get('fst2vcdPath') });
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: 'HDL Debug: reading waves' },
                () => waves.open());
        } else {
            waves = new GtkWave(wave, { gtkwave: cfg.get('gtkwavePath'), log: m => this.log(m) });
        }
        this.waves = waves;
        vscode.commands.executeCommand('setContext', 'hdlDebug.wavesOpen', true);
        waves.on('exit', err => {
            if (err) vscode.window.showErrorMessage(`HDL Debug: ${viewer === 'vaporview' ? 'VaporView' : 'GTKWave'} failed: ${err.message}`);
            if (this.waves !== waves) return;
            this.waves = null;
            this.waveMap = null;
            this.marker = -1;
            this.values.clear();
            vscode.commands.executeCommand('setContext', 'hdlDebug.wavesOpen', false);
            this.scopeChanged();
        });
        waves.on('treeSelect', name => this.followWave(name.trim()));
        await this._mapWaves();
        this.log(`${viewer === 'vaporview' ? 'VaporView' : 'GTKWave'}: ${wave}; design top at '${this.waveMap.prefix}' in the waveform`);
    }

    // 'vaporview' or 'gtkwave', from the setting; auto is VaporView when it is installed
    waveViewer() {
        const v = vscode.workspace.getConfiguration('hdlDebug').get('waveViewer') || 'auto';
        if (v !== 'auto') return v;
        return vaporViewInstalled(vscode) ? 'vaporview' : 'gtkwave';
    }

    // A terminal as a tab beside the waves
    async terminalBesideWaves() {
        await this._requireWaves();
        if (!this.waves.openTerminal) throw new Error('GTKWave shows its waves in its own window');
        await this.waves.openTerminal();
    }

    // Fill the editor area with the waves group, or give the source its share back
    async toggleWavesMaximized() {
        await this._requireWaves();
        if (!this.waves.openTerminal) return this.waves.present();
        const active = vscode.window.tabGroups.activeTabGroup;
        const wavesActive = active.tabs.some(t => t.input instanceof vscode.TabInputCustom && t.input.viewType === VAPORVIEW_TYPE);
        if (!wavesActive) await this.waves.focus();
        await vscode.commands.executeCommand('workbench.action.toggleMaximizeEditorGroup');
    }

    async _mapWaves() {
        this.waveMap = new WaveMap(this.db, await this.waves.facNames());
        this.timeUnit = await this.waves.timeUnit();
    }

    async reloadWaves() {
        if (!this.waves) return this.openWaves();
        await this.waves.reload();
        await this._mapWaves();
        await this.refreshValues();
    }

    async _requireWaves() {
        if (!this.waves || !this.waves.alive) await this.openWaves();
        if (!this.waves) throw new Error('The waveform viewer is not running');
    }

    async addToWaves(item) {
        if (item && item.inst && !item.var) return this.addInstanceSignals(item.inst);
        let s;
        if (item && item.inst) {
            s = item;
        } else {
            s = this.resolveAtCursor();
            if (!s.var) return this.addInstanceSignals(s.inst);
        }
        await this._requireWaves();
        const name = this.waveMap.waveName(s.inst, s.var);
        if (!name) throw new Error(`${s.inst.path}.${s.var.name} is not in the waveform`);
        await this.waves.addSignals([name]);
        await this.waves.highlight([name]);
        this.highlighted = [name];  // Selected by us, so not followed back to the source
    }

    async addInstanceSignals(inst) {
        await this._requireWaves();
        const names = orderedVars(inst).map(v => this.waveMap.waveName(inst, v)).filter(Boolean);
        if (!names.length) throw new Error(`No signal of ${inst.path} is in the waveform`);
        await this.waves.addSignals(names);
    }

    // A signal selected in GTKWave: show its declaration
    followWave(waveName) {
        if (!this.db || !this.waveMap) return;
        if (!vscode.workspace.getConfiguration('hdlDebug').get('followWaveSelection')) return;
        const s = this.waveMap.designSignal(waveName);
        if (!s) return;
        this.setScope(s.inst);
        this.openLocation(s.var.loc, { preserveFocus: false });
    }

    async poll() {
        if (!this.waves || !this.waves.alive || this.polling || !this.waveMap) return;
        this.polling = true;
        try {
            const p = await this.waves.poll();
            if (p.marker !== this.marker) {
                this.marker = p.marker;
                this.scopeChanged();
            }
            const added = p.highlighted.filter(n => !this.highlighted.includes(n));
            this.highlighted = p.highlighted;
            if (added.length === 1) this.followWave(added[0]);
        } catch (e) {
            // GTKWave exiting rejects pending calls; its exit handler resets the session
        } finally {
            this.polling = false;
        }
    }

    // Fetch the scope's signal values at the cursor, then redraw what shows them
    async refreshValues() {
        this.values.clear();
        if (this.waves && this.waves.alive && this.waveMap && this.marker >= 0 && this.scope) {
            const names = orderedVars(this.scope).map(v => this.waveMap.waveName(this.scope, v)).filter(Boolean);
            try {
                const vals = await this.waves.valuesAt(this.marker, names);
                names.forEach((n, i) => { if (vals[i]) this.values.set(n, formatValue(vals[i])); });
            } catch (e) {
                this.log(`values: ${e.message}`);
            }
        }
        this.signals.refresh();
        this.updateDecorations();
    }

    valueOf(inst, v) {
        if (inst !== this.scope || !this.waveMap) return undefined;
        const n = this.waveMap.waveName(inst, v);
        return n ? this.values.get(n) : undefined;
    }

    toggleInlineValues() {
        const cfg = vscode.workspace.getConfiguration('hdlDebug');
        cfg.update('inlineValues', !cfg.get('inlineValues'), vscode.ConfigurationTarget.Global)
            .then(() => this.updateDecorations());
    }

    // Values at the end of each visible line of the scope's module that names its signals
    updateDecorations() {
        const show = vscode.workspace.getConfiguration('hdlDebug').get('inlineValues');
        for (const editor of vscode.window.visibleTextEditors) {
            const decos = [];
            if (show && this.db && this.scope && this.values.size) {
                const mod = this.scope.module;
                const file = realpath(editor.document.uri.fsPath);
                if (mod.loc && mod.loc.file === file) {
                    const [first, last] = this.moduleLines(mod, editor.document.lineCount);
                    for (const visible of editor.visibleRanges) {
                        const from = Math.max(first, visible.start.line);
                        const to = Math.min(last, visible.end.line);
                        for (let line = from; line <= to; line++) {
                            const text = stripComment(editor.document.lineAt(line).text);
                            const shown = [];
                            for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_$]*/g)) {
                                const v = mod.vars.get(m[0]);
                                if (!v || shown.some(s => s.v === v)) continue;
                                const val = this.valueOf(this.scope, v);
                                if (val !== undefined) shown.push({ v, val });
                                if (shown.length >= MAX_INLINE_PER_LINE) break;
                            }
                            if (!shown.length) continue;
                            const range = editor.document.lineAt(line).range;
                            decos.push({
                                range: new vscode.Range(range.end, range.end),
                                renderOptions: { after: { contentText: shown.map(s => `${s.v.name}=${s.val}`).join('  ') } },
                            });
                        }
                    }
                }
            }
            editor.setDecorations(this.decoration, decos);
        }
    }

    // 0-based first and last lines of a module: to the next module in its file
    moduleLines(mod, lineCount) {
        let next = lineCount + 1;
        for (const m of this.db.modules.values()) {
            if (m.loc && m.loc.file === mod.loc.file && m.loc.line > mod.loc.line && m.loc.line < next) next = m.loc.line;
        }
        return [mod.loc.line - 1, next - 2];
    }
}

// ------------------------------------------------------------------------------------------
// Views

class HierarchyProvider {
    constructor(session) {
        this.session = session;
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
    }
    refresh() { this._emitter.fire(); }
    getChildren(el) {
        const db = this.session.db;
        if (!db) return [];
        if (!el) return [{ inst: db.top }];
        return el.inst.children.map(inst => ({ inst }));
    }
    getTreeItem(el) {
        const inst = el.inst;
        const item = new vscode.TreeItem(inst.name,
            inst.children.length ? (inst.parent ? vscode.TreeItemCollapsibleState.Collapsed
                                                : vscode.TreeItemCollapsibleState.Expanded)
                                 : vscode.TreeItemCollapsibleState.None);
        item.id = inst.path;
        item.description = inst.module.origName;
        item.tooltip = `${inst.path} (${inst.module.origName})`;
        const isScope = inst === this.session.scope;
        item.iconPath = new vscode.ThemeIcon(isScope ? 'target' : 'symbol-module',
            isScope ? new vscode.ThemeColor('charts.blue') : undefined);
        item.contextValue = 'instance';
        item.command = { command: 'hdlDebug.selectInstance', title: 'Select', arguments: [inst] };
        return item;
    }
}

class SignalsProvider {
    constructor(session) {
        this.session = session;
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
    }
    refresh() { this._emitter.fire(); }
    getChildren(el) {
        const s = this.session;
        if (el || !s.db || !s.scope) return [];
        return orderedVars(s.scope).map(v => ({ inst: s.scope, var: v }));
    }
    getTreeItem(el) {
        const v = el.var;
        const item = new vscode.TreeItem(v.name, vscode.TreeItemCollapsibleState.None);
        const val = this.session.valueOf(el.inst, v);
        const dir = { INPUT: 'in', OUTPUT: 'out', INOUT: 'inout' }[v.direction] || '';
        item.description = [dir, v.range ? `[${v.range}]` : '', val !== undefined ? `= ${val}` : ''].filter(Boolean).join(' ');
        item.tooltip = `${el.inst.path}.${v.name}: ${v.dtype || v.kind}`;
        item.iconPath = new vscode.ThemeIcon(varIcon(v));
        item.contextValue = 'signal';
        item.command = { command: 'hdlDebug.openLocation', title: 'Go to Declaration', arguments: [v.loc] };
        return item;
    }
}

// A trace: a signal, the places that drive it (or that it feeds), and the signals there.
// With waves, a trace is a snapshot at a time: each driver is marked active or not at the
// signal's last change, and its inputs are shown at the time it read them (lib/activedriver.js),
// so expanding a trace steps back through the run.
class TraceProvider {
    constructor(session) {
        this.session = session;
        this.root = null;
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
    }
    clear() { this.root = null; this._emitter.fire(); }

    async show(inst, v, direction, time) {
        const root = { kind: 'signal', inst, var: v, direction, time, path: [], id: `root:${direction}:${inst.path}.${v.name}@${time}` };
        await this._fillValues([root], time);
        this.root = root;
        this._emitter.fire();
        const view = this.session.traceView;
        if (view) {
            view.title = `${direction === 'drivers' ? 'Drivers' : 'Loads'}: ${v.name}`;
            view.description = time !== undefined ? `at ${time}${this.session.timeUnit || ''}` : 'structure only (no waves)';
        }
    }

    async retrace() {
        if (!this.root) return;
        await this.show(this.root.inst, this.root.var, this.root.direction, this.session.traceTime());
    }

    // Each signal node's value and last change at 'time'
    async _fillValues(nodes, time) {
        if (time === undefined || !nodes.length) return;
        try {
            const vals = await this.session.waveQuery.at(nodes, time);
            nodes.forEach((n, i) => {
                if (vals[i]) {
                    n.value = formatValue(vals[i].value);
                    n.changeTime = vals[i].time;
                }
            });
        } catch (e) {
            this.session.log(`trace values: ${e.message}`);
        }
    }

    async getChildren(el) {
        if (!el) return this.root ? [this.root] : [];
        const s = this.session;
        if (el.kind === 'signal') {
            const key = `${el.inst.path}.${el.var.name}`;
            let results;
            if (el.time !== undefined) {
                try {
                    const analyze = el.direction === 'drivers' ? analyzeDrivers : analyzeLoads;
                    results = (await analyze(s.db, s.waveQuery, el.inst, el.var, el.time)).entries;
                } catch (e) {
                    s.log(`trace: ${e.message}`);
                }
            }
            if (!results) results = s.db[el.direction](el.inst, el.var).map(entry => ({ entry, status: null, time: undefined }));
            // Active drivers first
            const rank = { active: 0, unknown: 1, null: 1, overridden: 2, inactive: 3 };
            results.sort((a, b) => rank[a.status] - rank[b.status]);
            return results.map((r, i) => ({
                kind: 'entry', entry: r.entry, status: r.status, time: r.time, direction: el.direction,
                path: el.path.concat(key), id: `${el.id}/${i}`,
            }));
        }
        const nodes = el.entry.next.map((n, i) => ({
            kind: 'signal', inst: n.inst, var: n.var, role: n.role, direction: el.direction, path: el.path,
            time: el.time, id: `${el.id}/${i}`,
        }));
        await this._fillValues(nodes, el.time);
        return nodes;
    }

    getTreeItem(el) {
        const unit = this.session.timeUnit || '';
        if (el.kind === 'entry') {
            const e = el.entry;
            const expand = e.next.length && (el.status === 'active' || el.status === null);
            const item = new vscode.TreeItem(e.label,
                !e.next.length ? vscode.TreeItemCollapsibleState.None
                    : expand ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
            item.id = el.id;
            const where = e.loc ? `${path.basename(e.loc.file)}:${e.loc.line}` : '';
            const status = { active: '● active', inactive: 'inactive', overridden: 'overridden', unknown: '? unknown' }[el.status];
            item.description = [where, status, el.status === 'active' && el.time !== undefined ? `inputs @${el.time}${unit}` : '']
                .filter(Boolean).join('  ');
            item.tooltip = [
                e.loc ? `${e.loc.file}:${e.loc.line}` : '',
                { active: 'Set the value shown.', inactive: 'Did not run when the value was set.',
                  overridden: 'Ran, but a later statement of the same process set the value.',
                  unknown: 'Cannot tell from the waveform (a signal is missing, X, or the timing is not recorded).' }[el.status] || '',
            ].filter(Boolean).join('\n');
            item.iconPath = el.status === 'active' ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'))
                : el.status === 'inactive' || el.status === 'overridden' ? new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('disabledForeground'))
                : el.status === 'unknown' ? new vscode.ThemeIcon('question')
                : new vscode.ThemeIcon(e.kind === 'port' ? 'plug' : 'symbol-event');
            item.command = { command: 'hdlDebug.openLocation', title: 'Open', arguments: [e.loc] };
            return item;
        }
        const key = `${el.inst.path}.${el.var.name}`;
        const loop = el.path.includes(key) && el.time === undefined;  // Without times, stop at feedback loops
        const item = new vscode.TreeItem(el.role ? el.var.name : key,
            loop ? vscode.TreeItemCollapsibleState.None
                 : el.role ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
        item.id = el.id;
        const since = el.changeTime !== undefined
            ? (el.changeTime === 0 ? 'since 0 (initial)' : `since ${el.changeTime}${unit}`) : '';
        item.description = [el.role ? el.inst.path : '', el.role && el.role !== 'data' ? `(${el.role})` : '',
            loop ? '(loop)' : '', el.value !== undefined ? `= ${el.value}` : '', since].filter(Boolean).join(' ');
        item.tooltip = `${key}: ${el.var.dtype || el.var.kind}` + (el.time !== undefined ? `\nread at ${el.time}${unit}` : '');
        item.iconPath = new vscode.ThemeIcon(el.role === 'clock' ? 'clock' : el.role === 'control' ? 'git-compare' : varIcon(el.var));
        item.contextValue = el.time !== undefined ? 'timedSignal' : 'signal';
        item.command = { command: 'hdlDebug.openLocation', title: 'Go to Declaration', arguments: [el.var.loc] };
        return item;
    }
}

// ------------------------------------------------------------------------------------------
// Helpers

// Ports first, in declaration order, then internal signals; parameters last
function orderedVars(inst) {
    const vars = [...inst.module.vars.values()];
    const rank = v => (v.direction !== 'NONE' ? 0 : /PARAM/.test(v.kind) ? 2 : 1);
    const line = v => (v.loc ? v.loc.line * 1000 + v.loc.col : 0);
    return vars.sort((a, b) => rank(a) - rank(b) || line(a) - line(b));
}

function varIcon(v) {
    if (v.direction === 'INPUT') return 'arrow-right';
    if (v.direction === 'OUTPUT') return 'arrow-left';
    if (v.direction === 'INOUT') return 'arrow-both';
    if (/PARAM/.test(v.kind)) return 'symbol-constant';
    return 'symbol-variable';
}

// GTKWave values: '0x0A' -> 'h0A', binary strings of x/z kept; single bits as is
function formatValue(val) {
    const m = /^0x([0-9A-Fa-f]+)$/.exec(val);
    return m ? `h${m[1]}` : val;
}

function stripComment(text) {
    const i = text.indexOf('//');
    return i >= 0 ? text.slice(0, i) : text;
}

function realpath(file) {
    try {
        return fs.realpathSync(file);
    } catch (e) {
        return file;
    }
}

module.exports = { activate, deactivate };
