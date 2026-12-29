'use strict';
// Run: node test/activedriver.test.js — active drivers from the examples' waveforms, read by
// lib/wavedata.js in place of the viewer.  Expected values worked out from the testbenches.
const assert = require('assert');
const path = require('path');
const { buildDesign } = require('../lib/designdb');
const { analyzeDrivers } = require('../lib/activedriver');
const { evaluate, parseConst } = require('../lib/evaluate');
const { readWaveData } = require('../lib/wavedata');

// The Verilator of the repository this folder sits in, else the one on the PATH
const VERILATOR = process.env.VERILATOR
    || [require('path').join(__dirname, '..', '..', 'bin', 'verilator')].find(f => require('fs').existsSync(f))
    || 'verilator';

async function load(name) {
    const root = path.join(__dirname, '..', 'examples', name);
    const db = await buildDesign({ root, verilator: VERILATOR, top: 'tb', sources: ['rtl.sv', 'tb.sv'] });
    const vcd = await readWaveData(path.join(root, 'wave.vcd'));
    const query = { at: async (sigs, t) => sigs.map(s => vcd.at(`${s.inst.path}.${s.var.name}`, t)) };
    const drivers = async (instPath, sig, T) => {
        const inst = db.instances.get(instPath);
        const r = await analyzeDrivers(db, query, inst, db.findVar(inst, sig), T);
        r.summary = r.entries.map(e => `${e.entry.loc.line}:${e.status}@${e.time}`);
        return r;
    };
    return { db, drivers };
}

(async () => {
    assert.strictEqual(parseConst("8'hff"), 255n);
    assert.strictEqual(parseConst("4'b1x01"), undefined);
    const env = { width: () => 8, value: () => 5n };
    assert.strictEqual(evaluate({ type: 'LOGAND', lhsp: [{ type: 'CONST', name: "1'h0" }], rhsp: [{ type: 'VARREF' }] }, env), 0n);

    // ---- counter: synchronous flops with if / else if
    const counter = await load('counter');
    // c1 became 5 at the t=115 edge, by 'else if (en) count <= next' (line 19), as rst was
    // 0 and en (c0[0], c0 = 9) was 1 just before the edge
    let r = await counter.drivers('tb.dut.u_cnt1', 'count', 120);
    assert.strictEqual(r.value, '0x05');
    assert.strictEqual(r.changeTime, 115);
    assert.deepStrictEqual(r.summary, ['18:inactive@114', '19:active@114']);
    // Its input 'next' at 114 is the adder's output, 5
    r = await counter.drivers('tb.dut.u_cnt1', 'next', 114);
    assert.strictEqual(r.value, '0x05');
    assert.deepStrictEqual(r.summary.map(s => s.split('@')[0]), ['16:active']);
    // During reset count stays 0, its value since time 0: reset writing 0 is no change, so
    // no driver set the value shown
    r = await counter.drivers('tb.dut.u_cnt1', 'count', 10);
    assert.strictEqual(r.changeTime, 0);
    assert.deepStrictEqual(r.summary, ['18:inactive@0', '19:inactive@0']);
    // An initializer set rst at time 0; an initial block's timing is not known
    r = await counter.drivers('tb', 'rst', 10);
    assert.deepStrictEqual(r.summary.map(s => s.split('@')[0]).sort(), ['2:active', '8:unknown']);

    // ---- mux: case / default, and an asynchronous reset
    const mux = await load('mux');
    // sel = 1 from t=32: the '2'd1, 2'd2' item drives y = b = 9
    r = await mux.drivers('tb.dut', 'y', 40);
    assert.strictEqual(r.value, '0x9');
    assert.deepStrictEqual(r.summary, ['12:inactive@32', '13:active@32', '14:inactive@32']);
    // sel = 3 from t=52: the default item drives y = 0
    r = await mux.drivers('tb.dut', 'y', 60);
    assert.deepStrictEqual(r.summary, ['12:inactive@52', '13:inactive@52', '14:active@52']);
    // q took y at the t=35 edge
    r = await mux.drivers('tb.dut', 'q', 40);
    assert.strictEqual(r.changeTime, 35);
    assert.ok(r.summary.some(s => /:active@34$/.test(s)), r.summary.join(' '));
    // rst_n fell at t=92, between clock edges: the reset cleared q then
    r = await mux.drivers('tb.dut', 'q', 95);
    assert.strictEqual(r.changeTime, 92);
    assert.strictEqual(r.value, '0x0');
    console.log('q at 95:', r.summary.join(' '));
    assert.ok(r.summary.some(s => /:active@91$/.test(s)), r.summary.join(' '));
    assert.ok(!r.summary.some(s => /:unknown/.test(s)), r.summary.join(' '));
    console.log('PASS');
})().catch(e => { console.error(e); process.exit(1); });
