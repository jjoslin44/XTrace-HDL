'use strict';
// Which driver set a signal's value at a time, from the waveform.
//
// The value at time T was set when the signal last changed, at tc <= T.  A driver set it if
// it ran then:
//   - a clocked statement, if one of its clock edges happened at tc, and its conditions held
//     just before the edge (at tc - 1, the values the flops sampled);
//   - a combinational statement or continuous assignment, if its conditions held at tc;
//   - a port connection always (it is a wire).
// Of several statements of one process that ran, the last in the source wins.  The inputs of
// a driver are then read at the time it read them: tc - 1 for a clocked statement, else tc,
// so following a trace steps back through the run.
//
// query.at(signals, t) -> [{ time, value } | null]: each signal's last change at or before t,
// with the value GTKWave prints ('0x0A', '1'); null for a signal not in the waveform.

const { evaluate, parseWaveValue } = require('./evaluate');

// Every variable address read by a JSON expression
function exprVars(node, out = new Set()) {
    if (!node || typeof node !== 'object') return out;
    if (node.type === 'VARREF') out.add(node.varp);
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(c => exprVars(c, out));
    }
    return out;
}

// Whether a statement's guards hold, from values at time t: true, false, or undefined.
// Signals in 'atEdge' are read at edgeT instead: an asynchronous reset that triggered the
// statement is tested at its new value.
async function guardsHold(db, query, inst, guards, t, atEdge = new Set(), edgeT = t) {
    if (!guards.length) return true;
    const addrs = new Set();
    for (const g of guards) {
        exprVars(g.cond || g.expr, addrs);
        (g.labels || []).forEach(l => exprVars(l, addrs));
    }
    const vars = [...addrs].map(a => inst.module.varsByAddr.get(a)).filter(Boolean);
    const early = vars.filter(v => !atEdge.has(v.addr));
    const late = vars.filter(v => atEdge.has(v.addr));
    const vals = (await query.at(early.map(v => ({ inst, var: v })), t))
        .concat(await query.at(late.map(v => ({ inst, var: v })), edgeT));
    const ordered = early.concat(late);
    const byAddr = new Map(ordered.map((v, i) => [v.addr, vals[i] ? parseWaveValue(vals[i].value) : undefined]));
    const env = { width: a => db.width(a), value: a => byAddr.get(a) };
    let unknown = false;
    for (const g of guards) {
        let ok;
        if (g.kind === 'if') {
            const c = evaluate(g.cond, env);
            ok = c === undefined ? undefined : (c !== 0n) === g.want;
        } else {
            const e = evaluate(g.expr, env);
            const labels = g.labels.map(l => evaluate(l, env));
            const matched = e !== undefined && labels.some(l => l === e);
            const undecided = e === undefined || labels.some(l => l === undefined);
            if (g.kind === 'case') ok = matched ? true : undecided ? undefined : false;
            else ok = matched ? false : undecided ? undefined : true;  // default
        }
        if (ok === false) return false;
        if (ok === undefined) unknown = true;
    }
    return unknown ? undefined : true;
}

// Whether one of a statement's clock edges happened exactly at tc: { hit, vars } with the
// addresses of the signals whose edge it was; hit is undefined if that is unknown
async function edgeAt(query, inst, edges, tc) {
    const vars = edges.map(e => inst.module.varsByAddr.get(e.varAddr));
    const vals = await query.at(vars.map(v => ({ inst, var: v })), tc);
    let unknown = false;
    const hitVars = new Set();
    for (let i = 0; i < edges.length; i++) {
        const c = vals[i];
        if (!c) {
            unknown = true;
            continue;
        }
        if (c.time !== tc) continue;
        const e = edges[i].edge;
        if (e === 'POS' ? c.value === '1' : e === 'NEG' ? c.value === '0' : true) hitVars.add(edges[i].varAddr);
    }
    return { hit: hitVars.size ? true : unknown ? undefined : false, vars: hitVars };
}

// The drivers of inst's signal v at time T, each with its status ('active', 'inactive',
// 'overridden' or 'unknown') and the time its inputs are read at.
// -> { value, changeTime, entries: [{ entry, status, time }] }
async function analyzeDrivers(db, query, inst, v, T) {
    const entries = db.drivers(inst, v);
    const [self] = await query.at([{ inst, var: v }], T);
    if (!self) {
        return { value: undefined, changeTime: undefined, entries: entries.map(entry => ({ entry, status: 'unknown', time: T })) };
    }
    const tc = self.time;
    const results = [];
    for (const entry of entries) {
        const st = entry.stmt;
        if (!st) {  // A port connection
            results.push({ entry, status: 'active', time: tc });
            continue;
        }
        if (st.kind === 'initialstatic') {  // An initializer, at time 0 only
            results.push({ entry, status: tc === 0 ? 'active' : 'inactive', time: tc });
            continue;
        }
        if (st.kind === 'initial' || st.kind === 'final') {  // Its timing is not in the waveform
            results.push({ entry, status: 'unknown', time: tc });
            continue;
        }
        const clocked = st.edges.length > 0;
        const sampleT = clocked ? Math.max(0, tc - 1) : tc;
        let status;
        const edge = clocked ? await edgeAt(query, inst, st.edges, tc) : { hit: true, vars: new Set() };
        if (edge.hit === false) {
            status = 'inactive';
        } else {
            const held = await guardsHold(db, query, inst, st.guards, sampleT, edge.vars, tc);
            status = held === false ? 'inactive' : held && edge.hit ? 'active' : 'unknown';
        }
        results.push({ entry, status, time: sampleT });
    }
    // Of a process's statements that ran, the last one's value stands
    const lastActive = new Map();
    for (const r of results) {
        if (r.status === 'active' && r.entry.stmt) {
            const prev = lastActive.get(r.entry.stmt.proc);
            if (!prev || prev.entry.stmt.order < r.entry.stmt.order) lastActive.set(r.entry.stmt.proc, r);
        }
    }
    for (const r of results) {
        if (r.status === 'active' && r.entry.stmt && lastActive.get(r.entry.stmt.proc) !== r) r.status = 'overridden';
    }
    return { value: self.value, changeTime: tc, entries: results };
}

// The loads of a signal at time T: what it feeds, read at the same time
async function analyzeLoads(db, query, inst, v, T) {
    const [self] = await query.at([{ inst, var: v }], T);
    return {
        value: self ? self.value : undefined,
        changeTime: self ? self.time : undefined,
        entries: db.loads(inst, v).map(entry => ({ entry, status: null, time: T })),
    };
}

module.exports = { analyzeDrivers, analyzeLoads };
