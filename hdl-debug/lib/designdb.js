'use strict';
// Design database built from Verilator's --json-only output: the instance hierarchy, each
// module's signals, and the statements and port connections that drive and load them.
//
// Verilator's JSON is the elaborated design: parameters are resolved (a module with different
// parameter values appears once per value set), every VARREF says whether it reads or writes,
// and points at its VAR by address.  This module needs nothing but Node.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// "e,16:28,16:33" -> { fileId: 'e', line: 16, col: 28, endLine: 16, endCol: 33 }
function parseLoc(loc) {
    const m = /^([^,]+),(\d+):(\d+),(\d+):(\d+)$/.exec(loc || '');
    if (!m) return null;
    return { fileId: m[1], line: +m[2], col: +m[3], endLine: +m[4], endCol: +m[5] };
}

// The child node lists of a JSON node, as [field, node] pairs
function* children(node) {
    for (const [key, value] of Object.entries(node)) {
        if (Array.isArray(value)) {
            for (const child of value) {
                if (child && typeof child === 'object') yield [key, child];
            }
        }
    }
}

// Every VARREF under a node, as { varAddr, access }
function collectRefs(node, out = []) {
    if (node.type === 'VARREF') out.push({ varAddr: node.varp, access: node.access });
    for (const [, child] of children(node)) collectRefs(child, out);
    return out;
}

const ASSIGN_TYPES = new Set(['ASSIGN', 'ASSIGNDLY', 'ASSIGNW', 'ASSIGNALIAS', 'ASSIGNFORCE']);
const PROCESS_TYPES = new Set(['ALWAYS', 'INITIAL', 'INITIALSTATIC', 'FINAL', 'ALWAYSPUBLIC']);

class DesignDb {
    constructor(tree, meta) {
        this.files = {};  // file id -> absolute path
        for (const [id, f] of Object.entries(meta.files || {})) this.files[id] = f.realpath;
        this.modules = new Map();  // addr -> module
        this.dtypes = new Map();  // addr -> { range: '7:0' or '', keyword: 'logic' }
        this._indexTypes(tree);
        for (const [, node] of children(tree)) {
            if (node.type === 'MODULE') this._addModule(node);
        }
        // The top is the module of level 1 (Verilator's own numbering)
        const tops = [...this.modules.values()].filter(m => m.level === 1);
        this.top = this._buildInstance(tops[0], tops[0] ? tops[0].origName : '', null);
        this.instances = new Map();  // path -> instance
        const index = inst => {
            this.instances.set(inst.path, inst);
            inst.children.forEach(index);
        };
        if (this.top) index(this.top);
    }

    _indexTypes(tree) {
        const walk = node => {
            if (/DTYPE$/.test(node.type || '') && node.addr) {
                this.dtypes.set(node.addr, { range: node.range || '', keyword: node.keyword || '' });
            }
            for (const [, child] of children(node)) walk(child);
        };
        walk(tree);
    }

    // Width in bits of a dtype
    width(dtypeAddr) {
        const d = this.dtypes.get(dtypeAddr);
        if (!d) return 1;
        const m = /^(-?\d+):(-?\d+)$/.exec(d.range);
        if (m) return Math.abs(+m[1] - +m[2]) + 1;
        return { int: 32, integer: 32, byte: 8, shortint: 16, longint: 64, time: 64 }[d.keyword] || 1;
    }

    _loc(node) {
        const loc = parseLoc(node.loc);
        if (!loc) return null;
        return { file: this.files[loc.fileId], line: loc.line, col: loc.col,
                 endLine: loc.endLine, endCol: loc.endCol };
    }

    _addModule(node) {
        const mod = {
            addr: node.addr,
            name: node.name,
            origName: node.origName || node.name,
            level: node.level,
            loc: this._loc(node),
            vars: new Map(),  // signal name (scoped by generate blocks) -> var
            varsByAddr: new Map(),
            cells: [],
            statements: [],  // { kind, loc, writes:[addr], reads:[addr], controls:[addr], clocks:[addr] }
        };
        this.modules.set(node.addr, mod);
        // Variables first, so statements can name them; a named begin (generate) scopes them
        const walkVars = (n, scope) => {
            for (const [, child] of children(n)) {
                if (child.type === 'VAR') {
                    const name = scope ? `${scope}.${child.name}` : child.name;
                    const range = (this.dtypes.get(child.dtypep) || {}).range || '';
                    const v = {
                        addr: child.addr,
                        name,
                        direction: child.direction || 'NONE',
                        kind: child.varType || 'VAR',
                        range,
                        width: this.width(child.dtypep),
                        dtype: (child.dtypeName || '') + (range ? ` [${range}]` : ''),
                        loc: this._loc(child),
                    };
                    mod.vars.set(name, v);
                    mod.varsByAddr.set(child.addr, v);
                } else if ((child.type === 'BEGIN' || child.type === 'GENBLOCK') && child.name
                           && !child.unnamed) {
                    walkVars(child, scope ? `${scope}.${child.name}` : child.name);
                } else if (child.type !== 'CELL') {
                    walkVars(child, scope);
                }
            }
        };
        walkVars(node, '');
        this._walkStatements(node, mod, { kind: 'module', controls: [], clocks: [], edges: [], guards: [], proc: 0 });
    }

    // Walk statements recording each assignment with the conditions that guard it
    _walkStatements(node, mod, ctx) {
        for (const [field, child] of children(node)) {
            const t = child.type;
            if (t === 'VAR' || /DTYPE$/.test(t || '')) continue;
            if (t === 'CELL') {
                this._addCell(child, mod);
                continue;
            }
            if (PROCESS_TYPES.has(t)) {
                const kind = t === 'ALWAYS' ? (child.keyword || 'always') : t.toLowerCase();
                const clocks = [];
                const edges = [];  // { varAddr, edge: 'POS' | 'NEG' | other }
                for (const [, c2] of children(child)) {
                    if (c2.type !== 'SENTREE') continue;
                    clocks.push(...collectRefs(c2).map(r => r.varAddr));
                    for (const item of c2.sensesp || []) {
                        for (const r of collectRefs(item)) edges.push({ varAddr: r.varAddr, edge: item.edgeType || '' });
                    }
                }
                this._procCount = (this._procCount || 0) + 1;
                this._walkStatements(child, mod, { kind, controls: [], clocks, edges, guards: [], proc: this._procCount });
                continue;
            }
            if (t === 'SENTREE') continue;  // Recorded by its process
            if (ASSIGN_TYPES.has(t)) {
                const lhs = (child.lhsp || []).flatMap(n => collectRefs(n));
                const rhs = (child.rhsp || []).flatMap(n => collectRefs(n));
                const writes = lhs.filter(r => r.access !== 'RD').map(r => r.varAddr);
                // Index expressions on the left read their signals
                const reads = rhs.map(r => r.varAddr)
                    .concat(lhs.filter(r => r.access === 'RD').map(r => r.varAddr));
                mod.statements.push({
                    kind: t === 'ASSIGNW' ? 'assign' : ctx.kind,
                    nonblocking: t === 'ASSIGNDLY',
                    proc: ctx.proc,
                    order: mod.statements.length,  // Later statements of a process override earlier ones
                    edges: ctx.edges,
                    guards: ctx.guards,  // Conditions that must hold for it to run (see activedriver.js)
                    loc: this._loc(child),
                    writes: uniq(writes),
                    reads: uniq(reads),
                    controls: uniq(ctx.controls),
                    clocks: uniq(ctx.clocks),
                });
                continue;
            }
            // Conditions guard the statements beneath them
            let controls = ctx.controls;
            if (t === 'IF' || t === 'WHILE' || t === 'CASE' || t === 'COND') {
                const condFields = ['condp', 'exprp'];
                const cond = condFields.flatMap(f => (child[f] || []).flatMap(n => collectRefs(n)));
                controls = controls.concat(cond.map(r => r.varAddr));
            }
            if (t === 'IF' && child.condp && child.condp.length === 1) {
                const cond = child.condp[0];
                const branch = (list, want) => {
                    const sub = { type: 'BEGIN' };
                    sub.stmtsp = list || [];
                    this._walkStatements(sub, mod, { ...ctx, controls, guards: ctx.guards.concat({ kind: 'if', cond, want }) });
                };
                branch(child.thensp, true);
                branch(child.elsesp, false);
                continue;
            }
            if (t === 'CASE' && child.exprp && child.exprp.length === 1) {
                const expr = child.exprp[0];
                const items = child.itemsp || [];
                const allLabels = items.flatMap(it => it.condsp || []);
                for (const item of items) {
                    const labels = item.condsp || [];
                    const guard = labels.length ? { kind: 'case', expr, labels }
                                                : { kind: 'default', expr, labels: allLabels };
                    const sub = { type: 'BEGIN', stmtsp: item.stmtsp || [] };
                    this._walkStatements(sub, mod, { ...ctx, controls, guards: ctx.guards.concat(guard) });
                }
                continue;
            }
            if (field === 'condsp' && t !== 'CASEITEM') continue;  // Case item labels
            this._walkStatements(child, mod, { ...ctx, controls });
        }
    }

    _addCell(node, mod) {
        const cell = { name: node.name, modAddr: node.modp, loc: this._loc(node), pins: [] };
        for (const pin of node.pinsp || []) {
            const refs = (pin.exprp || []).flatMap(n => collectRefs(n));
            cell.pins.push({ port: pin.name, portVarAddr: pin.modVarp, loc: this._loc(pin), refs });
        }
        mod.cells.push(cell);
    }

    _buildInstance(mod, path, parent) {
        if (!mod) return null;
        const inst = { path, name: path.split('.').pop(), module: mod, parent, cell: null, children: [] };
        for (const cell of mod.cells) {
            const child = this._buildInstance(this.modules.get(cell.modAddr), `${path}.${cell.name}`, inst);
            if (child) {
                child.cell = cell;
                inst.children.push(child);
            }
        }
        return inst;
    }

    // ---------------------------------------------------------------- queries

    // Instances of a module (by source name)
    instancesOf(origName) {
        return [...this.instances.values()].filter(i => i.module.origName === origName);
    }

    // The module whose declaration in 'file' most closely precedes 'line'
    moduleAt(file, line) {
        let best = null;
        for (const mod of this.modules.values()) {
            if (!mod.loc || mod.loc.file !== file || mod.loc.line > line) continue;
            if (!best || mod.loc.line > best.loc.line) best = mod;
        }
        return best;
    }

    // Find a signal of an instance by name, allowing the name without its generate scope
    findVar(inst, name) {
        const vars = inst.module.vars;
        if (vars.has(name)) return vars.get(name);
        for (const v of vars.values()) if (v.name.endsWith(`.${name}`)) return v;
        return null;
    }

    // What drives inst's signal.  Each entry is a place in the source, with the signals that
    // feed it, to trace further: { label, loc, kind, next: [{inst, var, role}] }
    drivers(inst, v) {
        const mod = inst.module;
        const out = [];
        const sig = addr => ({ inst, var: mod.varsByAddr.get(addr) });
        for (const st of mod.statements) {
            if (!st.writes.includes(v.addr)) continue;
            out.push({
                label: `${st.kind}${st.nonblocking ? ' (<=)' : ''}`,
                kind: st.kind,
                stmt: st,
                loc: st.loc,
                next: [
                    ...st.reads.map(a => ({ ...sig(a), role: 'data' })),
                    ...st.controls.map(a => ({ ...sig(a), role: 'control' })),
                    ...st.clocks.map(a => ({ ...sig(a), role: 'clock' })),
                ].filter(n => n.var && n.var !== v),
            });
        }
        // Child instance outputs connected to this signal
        for (const child of inst.children) {
            for (const pin of child.cell.pins) {
                if (!pin.refs.some(r => r.varAddr === v.addr && r.access !== 'RD')) continue;
                const port = child.module.varsByAddr.get(pin.portVarAddr);
                out.push({
                    label: `output ${child.name}.${pin.port}`,
                    kind: 'port',
                    loc: pin.loc,
                    next: port ? [{ inst: child, var: port, role: 'data' }] : [],
                });
            }
        }
        // An input port is driven by its connection in the parent
        if (v.direction === 'INPUT' || v.direction === 'INOUT') {
            const pc = this._parentPin(inst, v);
            if (pc) {
                out.push({
                    label: `input from ${inst.parent.path}`,
                    kind: 'port',
                    loc: pc.pin.loc,
                    next: pc.pin.refs
                        .map(r => ({ inst: inst.parent, var: inst.parent.module.varsByAddr.get(r.varAddr), role: 'data' }))
                        .filter(n => n.var),
                });
            }
        }
        return out;
    }

    // What inst's signal feeds, in the same form as drivers()
    loads(inst, v) {
        const mod = inst.module;
        const out = [];
        for (const st of mod.statements) {
            const role = st.reads.includes(v.addr) ? 'data'
                : st.controls.includes(v.addr) ? 'control'
                : st.clocks.includes(v.addr) ? 'clock' : null;
            if (!role) continue;
            out.push({
                label: `${st.kind} (${role})`,
                kind: st.kind,
                loc: st.loc,
                next: st.writes.map(a => ({ inst, var: mod.varsByAddr.get(a), role }))
                    .filter(n => n.var && n.var !== v),
            });
        }
        for (const child of inst.children) {
            for (const pin of child.cell.pins) {
                if (!pin.refs.some(r => r.varAddr === v.addr && r.access !== 'WR')) continue;
                const port = child.module.varsByAddr.get(pin.portVarAddr);
                out.push({
                    label: `input ${child.name}.${pin.port}`,
                    kind: 'port',
                    loc: pin.loc,
                    next: port ? [{ inst: child, var: port, role: 'data' }] : [],
                });
            }
        }
        if (v.direction === 'OUTPUT' || v.direction === 'INOUT') {
            const pc = this._parentPin(inst, v);
            if (pc) {
                out.push({
                    label: `output to ${inst.parent.path}`,
                    kind: 'port',
                    loc: pc.pin.loc,
                    next: pc.pin.refs.filter(r => r.access !== 'RD')
                        .map(r => ({ inst: inst.parent, var: inst.parent.module.varsByAddr.get(r.varAddr), role: 'data' }))
                        .filter(n => n.var),
                });
            }
        }
        return out;
    }

    _parentPin(inst, v) {
        if (!inst.parent || !inst.cell) return null;
        const pin = inst.cell.pins.find(p => p.portVarAddr === v.addr);
        return pin ? { pin } : null;
    }
}

function uniq(list) {
    return [...new Set(list.filter(Boolean))];
}

// Run Verilator to export the design, and load it.  project: { root, verilator, top, sources,
// args }.  Resolves to a DesignDb; rejects with Verilator's messages.
function buildDesign(project) {
    const outDir = path.join(project.root, '.hdl-debug');
    fs.mkdirSync(outDir, { recursive: true });
    const treeFile = path.join(outDir, 'design.tree.json');
    const metaFile = path.join(outDir, 'design.tree.meta.json');
    const args = [
        '--json-only', '-Wno-fatal', '--timing',
        '--json-only-output', treeFile, '--json-only-meta-output', metaFile,
        '-Mdir', outDir,
        ...(project.top ? ['--top-module', project.top] : []),
        ...(project.args || []),
        ...(project.sources || []),
    ];
    return new Promise((resolve, reject) => {
        execFile(project.verilator, args, { cwd: project.root, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
            if (err && !fs.existsSync(treeFile)) {
                reject(new Error(`Verilator failed:\n${stderr || err.message}`));
                return;
            }
            try {
                resolve(loadDesign(treeFile, metaFile));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function loadDesign(treeFile, metaFile) {
    const tree = JSON.parse(fs.readFileSync(treeFile, 'utf8'));
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    return new DesignDb(tree, meta);
}

module.exports = { DesignDb, buildDesign, loadDesign, parseLoc };
