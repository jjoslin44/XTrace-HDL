'use strict';
// Reader for a waveform dump's signal names and value changes, for viewers that do not answer
// those queries themselves (VaporView). Reads VCD directly and FST through GTKWave's fst2vcd.
// Values come out as GTKWave prints them: a bit for 1-bit signals, the bits when any is x or z,
// else 0x and upper-case hex.

const fs = require('fs');
const { spawn } = require('child_process');

const UNITS = { s: 1, ms: 1e-3, us: 1e-6, ns: 1e-9, ps: 1e-12, fs: 1e-15 };

class WaveData {
    constructor() {
        this.signals = new Map();  // id -> { width, times: number[], values: string[] }
        this.names = new Map();  // full name -> id
        this.timescale = { scale: 1, unit: 's' };
        this.endTime = 0;
    }

    // Seconds per dump time tick
    get tick() {
        return this.timescale.scale * UNITS[this.timescale.unit];
    }

    facNames() {
        return [...this.names.keys()];
    }

    // { time, value } of a signal's last change at or before t, or null
    at(name, t) {
        const sig = this.signals.get(this.names.get(name));
        if (!sig || !sig.times.length || sig.times[0] > t) return null;
        let lo = 0;
        let hi = sig.times.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (sig.times[mid] <= t) lo = mid;
            else hi = mid - 1;
        }
        return { time: sig.times[lo], value: format(sig.values[lo], sig.width) };
    }
}

function format(bits, width) {
    if (width === 1 || /[^01]/.test(bits)) return bits;
    return '0x' + BigInt('0b' + bits).toString(16).toUpperCase().padStart(Math.ceil(width / 4), '0');
}

// VCD tokens, parsed as they arrive so a large dump is never held as text
class VcdParser {
    constructor(data) {
        this.data = data;
        this.scope = [];
        this.time = 0;
        this.body = false;
        this.pending = [];  // Tokens of a header command up to its $end
        this.inCommand = null;
        this.vector = null;  // Value of a b/r/s change, waiting for its id
    }

    token(t) {
        const d = this.data;
        if (this.inCommand) {
            if (t !== '$end') {
                this.pending.push(t);
                return;
            }
            this.command(this.inCommand, this.pending);
            this.inCommand = null;
            this.pending = [];
            return;
        }
        if (this.vector !== null) {
            this.change(t, this.vector);
            this.vector = null;
            return;
        }
        if (t[0] === '$') {
            // $dumpvars, $dumpall, $dumpon, $dumpoff and their $end only bracket changes
            if (this.body && t !== '$comment') return;
            this.inCommand = t;
            return;
        }
        if (t[0] === '#') {
            this.time = Number(t.slice(1));
            if (this.time > d.endTime) d.endTime = this.time;
            return;
        }
        const c = t[0];
        if (c === 'b' || c === 'B') this.vector = t.slice(1).toLowerCase();
        else if (c === 'r' || c === 'R' || c === 's' || c === 'S') this.vector = t.slice(1);
        else if ('01xzXZ'.includes(c)) this.change(t.slice(1), c.toLowerCase());
    }

    command(name, args) {
        const d = this.data;
        if (name === '$scope') {
            this.scope.push(args[1]);
        } else if (name === '$upscope') {
            this.scope.pop();
        } else if (name === '$var') {
            const width = Number(args[1]);
            const id = args[2];
            if (!d.signals.has(id)) d.signals.set(id, { width, times: [], values: [] });
            d.names.set([...this.scope, args[3]].join('.'), id);
        } else if (name === '$timescale') {
            const m = /^(\d+)\s*([a-z]+)$/.exec(args.join(''));
            if (m && UNITS[m[2]]) d.timescale = { scale: Number(m[1]), unit: m[2] };
        } else if (name === '$enddefinitions') {
            this.body = true;
        }
    }

    change(id, value) {
        const sig = this.data.signals.get(id);
        if (!sig) return;
        let v = value;
        // A vector shorter than its width extends with 0, or with its leading x or z
        if (v.length < sig.width && /^[01xz]+$/.test(v)) {
            v = (v[0] === '1' ? '0' : v[0]).repeat(sig.width - v.length) + v;
        }
        const n = sig.times.length;
        if (n && sig.times[n - 1] === this.time) sig.values[n - 1] = v;
        else {
            sig.times.push(this.time);
            sig.values.push(v);
        }
    }
}

function parseStream(stream) {
    return new Promise((resolve, reject) => {
        const data = new WaveData();
        const parser = new VcdParser(data);
        let rest = '';
        stream.setEncoding('latin1');
        stream.on('data', chunk => {
            const tokens = (rest + chunk).split(/\s+/);
            rest = tokens.pop();  // May continue in the next chunk
            for (const t of tokens) if (t) parser.token(t);
        });
        stream.on('end', () => {
            if (rest) parser.token(rest);
            resolve(data);
        });
        stream.on('error', reject);
    });
}

// Read a VCD or FST dump
async function readWaveData(file, { fst2vcd = 'fst2vcd' } = {}) {
    if (!/\.fst$/i.test(file)) return parseStream(fs.createReadStream(file));
    const child = spawn(fst2vcd, ['-f', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    const exited = new Promise((resolve, reject) => {
        child.on('error', e => reject(new Error(`${fst2vcd}: ${e.message}`)));
        child.on('close', code => (code ? reject(new Error(`${fst2vcd} failed: ${err.trim()}`)) : resolve()));
    });
    const [data] = await Promise.all([parseStream(child.stdout), exited]);
    return data;
}

module.exports = { readWaveData, WaveData, UNITS };
