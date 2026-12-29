'use strict';
// Map between design signals (instance path + signal name) and waveform signal names.
// The waveform may hold the design under another root: a design loaded with top 'top' is
// 'tb.dut' in a waveform dumped from a testbench.  The prefix is found as the one under which
// most of the top module's signals exist in the waveform.

const { stripRange } = require('./gtkwave');

class WaveMap {
    constructor(db, facNames) {
        this.db = db;
        this.facs = new Set(facNames.map(stripRange));
        this.prefix = this._findPrefix();
    }

    _findPrefix() {
        const top = this.db.top;
        // Candidates: where the top module's signals appear in the waveform
        const candidates = new Set();
        for (const fac of this.facs) {
            for (const name of top.module.vars.keys()) {
                if (fac === name) candidates.add('');
                else if (fac.endsWith('.' + name)) candidates.add(fac.slice(0, fac.length - name.length));
            }
        }
        // Score each by the signals of the whole hierarchy under it, as the top's own signals,
        // as clk, may also appear in a lower scope
        const rels = [];
        for (const inst of this.db.instances.values()) {
            const rel = inst.path === top.path ? '' : inst.path.slice(top.path.length + 1) + '.';
            for (const name of inst.module.vars.keys()) {
                rels.push(rel + name);
                if (rels.length >= 5000) break;
            }
            if (rels.length >= 5000) break;
        }
        let best = `${top.path}.`;
        let bestCount = 0;
        for (const prefix of candidates) {
            let count = 0;
            for (const rel of rels) if (this.facs.has(prefix + rel)) count++;
            if (count > bestCount) {
                best = prefix;
                bestCount = count;
            }
        }
        return best;
    }

    // Waveform name of an instance's signal, or null if the waveform lacks it
    waveName(inst, v) {
        const rel = inst.path === this.db.top.path ? '' : inst.path.slice(this.db.top.path.length + 1) + '.';
        const name = this.prefix + rel + v.name;
        return this.facs.has(name) ? name : null;
    }

    // { inst, var } of a waveform name, or null
    designSignal(waveName) {
        const name = stripRange(waveName);
        if (!name.startsWith(this.prefix)) return null;
        const parts = name.slice(this.prefix.length).split('.');
        // Signals in generate blocks hold dots, so try each split into instance and signal
        for (let k = parts.length - 1; k >= 0; k--) {
            const instPath = [this.db.top.path, ...parts.slice(0, k)].join('.');
            const inst = this.db.instances.get(instPath);
            if (!inst) continue;
            const v = inst.module.vars.get(parts.slice(k).join('.'));
            if (v) return { inst, var: v };
        }
        return null;
    }
}

module.exports = { WaveMap };
