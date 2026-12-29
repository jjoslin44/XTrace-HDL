'use strict';
// Waves shown by the VaporView extension (lramseyer.vaporview), in an editor group below the
// source. VaporView draws the waveform and reports its cursor and selection; signal names and
// value changes, which its API does not give, come from reading the dump (lib/wavedata.js).
// Same interface as lib/gtkwave.js.
//
// VaporView moves a viewer that is not the focused editor into the focused group before it acts
// on a command, so each command first focuses the viewer in its own group, then gives focus back.

const { EventEmitter } = require('events');
const { readWaveData, UNITS } = require('./wavedata');

const EXTENSION = 'lramseyer.vaporview';
const VIEW_TYPE = 'vaporview.waveformViewer';
const WAVES_SHARE = 0.38;  // Height of the waves group, of the editor area
const READY_MS = 10000;

function isInstalled(vscode) {
    return !!vscode.extensions.getExtension(EXTENSION);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

class VaporView extends EventEmitter {
    constructor(waveFile, { vscode, log = () => {}, fst2vcd = 'fst2vcd' }) {
        super();
        this.vscode = vscode;
        this.file = waveFile;
        this.uri = vscode.Uri.file(waveFile);
        this.log = log;
        this.fst2vcd = fst2vcd;
        this.alive = false;
        this.marker = -1;
        this.highlighted = [];
        this.subscriptions = [];
    }

    async open() {
        const vscode = this.vscode;
        const ext = vscode.extensions.getExtension(EXTENSION);
        if (!ext) throw new Error('VaporView is not installed');
        const api = await ext.activate();
        const ours = e => e && String(e.uri) === this.uri.toString();
        this.subscriptions.push(
            api.onDidSetMarker(e => { if (ours(e)) this.marker = this._ticks(e.time, e.units); }),
            api.onDidSelectSignal(e => { if (ours(e)) this.highlighted = e.instancePath.slice(); }),
            vscode.window.tabGroups.onDidChangeTabs(e => {
                if (e.closed.some(t => this._isOurs(t)) && !this._tab()) this._close();
            }),
        );
        const [data] = await Promise.all([readWaveData(this.file, { fst2vcd: this.fst2vcd }), this._show(true)]);
        this.data = data;
        this.alive = true;
        this.log(`VaporView: ${this.file}`);
    }

    _isOurs(tab) {
        return tab.input instanceof this.vscode.TabInputCustom && tab.input.viewType === VIEW_TYPE
            && tab.input.uri.toString() === this.uri.toString();
    }

    _tab() {
        for (const group of this.vscode.window.tabGroups.all) {
            for (const tab of group.tabs) if (this._isOurs(tab)) return tab;
        }
        return null;
    }

    // The editor group for waves: the one holding the viewer, or a new one below the editors
    async _wavesColumn() {
        const vscode = this.vscode;
        const tab = this._tab();
        if (tab) return tab.group.viewColumn;
        const groups = vscode.window.tabGroups.all;
        if (groups.length === 1) {
            await vscode.commands.executeCommand('vscode.setEditorLayout', {
                orientation: 1,  // Groups stacked top to bottom
                groups: [{ size: 1 - WAVES_SHARE }, { size: WAVES_SHARE }],
            });
            return vscode.ViewColumn.Two;
        }
        return Math.max(...groups.map(g => g.viewColumn));
    }

    // Show the viewer in the waves group; with focus, it is VaporView's active document
    async _show(focus) {
        const vscode = this.vscode;
        const viewColumn = await this._wavesColumn();
        await vscode.commands.executeCommand('vscode.openWith', this.uri, VIEW_TYPE, { viewColumn, preserveFocus: !focus });
        if (focus) await this._whenActive();
    }

    async _whenActive() {
        const deadline = Date.now() + READY_MS;
        while (Date.now() < deadline) {
            const state = await this.vscode.commands.executeCommand('waveformViewer.getViewerState', {});
            if (state && state.fileName === this.uri.fsPath) return;
            await sleep(50);
        }
        throw new Error(`VaporView did not open ${this.file}`);
    }

    // Run VaporView commands on this viewer without it leaving its group: fn gets a function
    // that runs one command
    async _withViewer(fn) {
        const vscode = this.vscode;
        const editor = vscode.window.activeTextEditor;
        await this._show(true);
        try {
            return await fn((id, args) => vscode.commands.executeCommand(id, { uri: this.uri.toString(), ...args }));
        } finally {
            if (editor) await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, selection: editor.selection });
        }
    }

    _close() {
        if (!this.alive) return;
        this.alive = false;
        this.subscriptions.forEach(d => d.dispose());
        this.subscriptions = [];
        this.emit('exit');
    }

    // Dump ticks of a time in some unit
    _ticks(time, units) {
        const unit = UNITS[String(units).replace('\u00b5', 'u')];
        return unit ? Math.round((time * unit) / this.data.tick) : Math.round(time);
    }

    async facNames() {
        return this.data.facNames();
    }

    async timeUnit() {
        const { scale, unit } = this.data.timescale;
        return scale === 1 ? unit : `${scale}${unit}`;
    }

    async addSignals(names) {
        await this._withViewer(async run => {
            for (const instancePath of names) await run('waveformViewer.addVariable', { instancePath, reveal: true });
        });
    }

    // Select a displayed signal
    async highlight(names) {
        if (!names.length) return;
        await this._withViewer(run => run('waveformViewer.addVariable', { instancePath: names[0], reveal: true }));
        this.highlighted = names.slice();
    }

    async setMarker(time) {
        await this._withViewer(run => run('waveformViewer.setMarker', { time }));
        this.marker = time;
    }

    async poll() {
        return { marker: this.marker, highlighted: this.highlighted };
    }

    async valuesAt(time, names) {
        return names.map(n => {
            const c = this.data.at(n, time);
            return c ? c.value : '';
        });
    }

    async changesAt(time, names) {
        return names.map(n => this.data.at(n, time));
    }

    async reload() {
        await this._withViewer(run => run('vaporview.reloadFile'));
        this.data = await readWaveData(this.file, { fst2vcd: this.fst2vcd });
    }

    async present() {
        await this._show(false);
    }

    async focus() {
        await this._show(true);
    }

    // A terminal as a tab beside the waves
    async openTerminal() {
        const vscode = this.vscode;
        const viewColumn = await this._wavesColumn();
        const terminal = vscode.window.createTerminal({ location: { viewColumn } });
        terminal.show();
        return terminal;
    }

    dispose() {
        this.subscriptions.forEach(d => d.dispose());
        this.subscriptions = [];
        this.alive = false;
    }
}

module.exports = { VaporView, isInstalled, VIEW_TYPE };
