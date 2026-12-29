'use strict';
// Drive GTKWave through its Tcl command line on stdin (gtkwave -W).  Each request is wrapped
// so its reply comes back on one stdout line tagged with the request id; GTKWave pushes
// events (a signal selected in its tree) on lines tagged @@EV.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

// Tcl run once at startup: the RPC wrapper, a poll of the cursor and the highlighted traces,
// values of many signals at one time, and a callback for signals selected in the tree.
const INIT_TCL = String.raw`
proc ::hdl_rpc {id script} {
    if {[catch {uplevel #0 $script} res]} {
        puts "@@E$id [string map {"\n" " "} $res]"
    } else {
        puts "@@R$id [string map {"\n" " "} $res]"
    }
    flush stdout
}
proc ::hdl_poll {} {
    set names [gtkwave::getDisplayedSignals]
    set n [gtkwave::getTotalNumTraces]
    set hl {}
    if {[llength $names] == $n} {
        for {set i 0} {$i < $n} {incr i} {
            if {[gtkwave::getTraceFlagsFromIndex $i] & 1} { lappend hl [lindex $names $i] }
        }
    }
    return [list [gtkwave::getMarker] $hl]
}
proc ::hdl_values {t names} {
    set out {}
    foreach n $names {
        if {[catch {gtkwave::signalChangeList $n -start_time $t -max 1} c] || [llength $c] < 2} {
            lappend out {}
        } else {
            lappend out [lindex $c 1]
        }
    }
    return $out
}
proc ::hdl_at {t names} {
    set out {}
    foreach n $names {
        if {[catch {gtkwave::signalChangeList $n -start_time $t -max 1} c] || [llength $c] < 2} {
            lappend out {}
        } else {
            lappend out [list [lindex $c 0] [lindex $c 1]]
        }
    }
    return $out
}
proc ::hdl_treecb {n1 n2 op} {
    puts "@@EV treeSelect [set ::gtkwave::cbTreeSigSelect]"
    flush stdout
}
trace add variable ::gtkwave::cbTreeSigSelect write ::hdl_treecb
`;

class GtkWave extends EventEmitter {
    constructor(waveFile, { gtkwave = 'gtkwave', log = () => {} } = {}) {
        super();
        this.waveFile = waveFile;
        this.log = log;
        this.nextId = 1;
        this.pending = new Map();
        this.buffer = '';
        this.proc = spawn(gtkwave, ['-W', waveFile], { stdio: ['pipe', 'pipe', 'pipe'] });
        this.proc.stdout.on('data', d => this._onData(d));
        this.proc.stderr.on('data', d => log(`gtkwave: ${d}`.trimEnd()));
        this.proc.on('error', e => this._close(e));
        this.proc.on('exit', () => this._close(null));
        this.proc.stdin.on('error', () => {});  // Reported as the process exiting
        this._write(INIT_TCL);
        this.alive = true;
    }

    _write(text) {
        if (this.proc.stdin.writable) this.proc.stdin.write(text + '\n');
    }

    _onData(data) {
        this.buffer += data;
        let nl;
        while ((nl = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, nl);
            this.buffer = this.buffer.slice(nl + 1);
            const m = /^@@([RE])(\d+) ?(.*)$/.exec(line);
            if (m) {
                const req = this.pending.get(+m[2]);
                if (req) {
                    this.pending.delete(+m[2]);
                    if (m[1] === 'R') req.resolve(m[3]);
                    else req.reject(new Error(`GTKWave: ${m[3]}`));
                }
            } else if (line.startsWith('@@EV ')) {
                const [, kind, ...rest] = line.split(' ');
                this.emit(kind, rest.join(' '));
            } else if (line.trim()) {
                this.log(`gtkwave: ${line}`);
            }
        }
    }

    _close(err) {
        if (!this.alive) return;
        this.alive = false;
        for (const req of this.pending.values()) req.reject(err || new Error('GTKWave exited'));
        this.pending.clear();
        this.emit('exit', err);
    }

    // Run a Tcl script in GTKWave; resolves to its result as a string
    call(script) {
        if (!this.alive) return Promise.reject(new Error('GTKWave is not running'));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this._write(`::hdl_rpc ${id} ${tclQuote(script)}`);
        });
    }

    addSignals(names) {
        return this.call(`gtkwave::addSignalsFromList ${tclList(names)}`);
    }

    // Select (highlight) signals in the wave pane, unselecting the rest
    async highlight(names) {
        // By index: matching by name compares GTKWave's short display names, as c0[7:0]
        const shown = parseTclList(await this.call('gtkwave::getDisplayedSignals')).map(stripRange);
        await this.call('gtkwave::unhighlightSignalsFromList [gtkwave::getDisplayedSignals]');
        for (const n of names) {
            const i = shown.indexOf(n);
            if (i >= 0) await this.call(`gtkwave::setTraceHighlightFromIndex ${i} on`);
        }
    }

    // { marker: time or -1, highlighted: [full signal names, without ranges] }
    async poll() {
        const res = parseTclList(await this.call('::hdl_poll'));
        return {
            marker: Number(res[0]),
            highlighted: parseTclList(res[1] || '').map(stripRange),
        };
    }

    // Values of signals at a time, in order; '' for one GTKWave does not know
    async valuesAt(time, names) {
        if (!names.length) return [];
        return parseTclList(await this.call(`::hdl_values ${time} ${tclList(names)}`));
    }

    // Each signal's last change at or before a time: [{ time, value } | null], in order
    async changesAt(time, names) {
        if (!names.length) return [];
        return parseTclList(await this.call(`::hdl_at ${time} ${tclList(names)}`)).map(item => {
            const [t, v] = parseTclList(item);
            return t === undefined ? null : { time: Number(t), value: v };
        });
    }

    async timeUnit() {
        const dim = await this.call('gtkwave::getTimeDimension');
        return { s: 's', m: 'ms', u: 'us', n: 'ns', p: 'ps', f: 'fs' }[dim] || '';
    }

    async facNames() {
        const n = Number(await this.call('gtkwave::getNumFacs'));
        const script = `set l {}; for {set i 0} {$i < ${n}} {incr i} { lappend l [gtkwave::getFacName $i] }; set l`;
        return parseTclList(await this.call(script));
    }

    setMarker(time) {
        return this.call(`gtkwave::setMarker ${time}`);
    }

    reload() {
        return this.call('gtkwave::reLoadFile');
    }

    present() {
        return this.call('gtkwave::presentWindow');
    }

    dispose() {
        if (this.alive) this.proc.kill();
    }
}

// 'tb.dut.c0[7:0]' -> 'tb.dut.c0'
function stripRange(name) {
    return name.replace(/\[[^\]]*\]$/, '');
}

function tclQuote(s) {
    return '"' + String(s).replace(/[\\"$\[\]]/g, c => '\\' + c) + '"';
}

function tclList(items) {
    return '[list ' + items.map(tclQuote).join(' ') + ']';
}

// Parse a Tcl list of plain words and {braced} groups
function parseTclList(s) {
    const out = [];
    let i = 0;
    while (i < s.length) {
        while (i < s.length && /\s/.test(s[i])) i++;
        if (i >= s.length) break;
        if (s[i] === '{') {
            let depth = 1;
            let j = i + 1;
            while (j < s.length && depth) {
                if (s[j] === '{') depth++;
                else if (s[j] === '}') depth--;
                j++;
            }
            out.push(s.slice(i + 1, j - 1));
            i = j;
        } else {
            let j = i;
            while (j < s.length && !/\s/.test(s[j])) j++;
            out.push(s.slice(i, j).replace(/\\(.)/g, '$1'));
            i = j;
        }
    }
    return out;
}

module.exports = { GtkWave, parseTclList, stripRange, tclQuote };
