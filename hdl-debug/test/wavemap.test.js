'use strict';
// Run: node test/wavemap.test.js
const assert = require('assert');
const path = require('path');
const { buildDesign } = require('../lib/designdb');
const { WaveMap } = require('../lib/wavemap');

// The Verilator of the repository this folder sits in, else the one on the PATH
const VERILATOR = process.env.VERILATOR
    || [require('path').join(__dirname, '..', '..', 'bin', 'verilator')].find(f => require('fs').existsSync(f))
    || 'verilator';
const root = path.join(__dirname, '..', 'examples', 'counter');
// The waveform's signal names, as GTKWave lists them
const facs = ['tb.clk', 'tb.rst', 'tb.dut.clk', 'tb.dut.rst', 'tb.dut.en', 'tb.dut.c0[7:0]', 'tb.dut.c1[7:0]',
    'tb.dut.wrap', 'tb.dut.u_cnt1.count[7:0]', 'tb.dut.u_cnt1.u_add.sum[7:0]'];

(async () => {
    // The design loaded from the testbench: names match the waveform's
    const tbDb = await buildDesign({ root, verilator: VERILATOR, top: 'tb', sources: ['rtl.sv', 'tb.sv'] });
    let map = new WaveMap(tbDb, facs);
    assert.strictEqual(map.prefix, 'tb.');
    let inst = tbDb.instances.get('tb.dut.u_cnt1');
    assert.strictEqual(map.waveName(inst, tbDb.findVar(inst, 'count')), 'tb.dut.u_cnt1.count');
    assert.strictEqual(map.waveName(inst, tbDb.findVar(inst, 'next')), null);  // Not dumped
    let s = map.designSignal('tb.dut.u_cnt1.u_add.sum[7:0]');
    assert.strictEqual(`${s.inst.path}.${s.var.name}`, 'tb.dut.u_cnt1.u_add.sum');

    // The design loaded without the testbench: its top 'top' is tb.dut in the waveform
    const rtlDb = await buildDesign({ root, verilator: VERILATOR, top: 'top', sources: ['rtl.sv'] });
    map = new WaveMap(rtlDb, facs);
    assert.strictEqual(map.prefix, 'tb.dut.');
    inst = rtlDb.instances.get('top.u_cnt1');
    assert.strictEqual(map.waveName(inst, rtlDb.findVar(inst, 'count')), 'tb.dut.u_cnt1.count');
    s = map.designSignal('tb.dut.c0[7:0]');
    assert.strictEqual(`${s.inst.path}.${s.var.name}`, 'top.c0');
    assert.strictEqual(map.designSignal('tb.clk'), null);  // Outside the design
    console.log('PASS');
})().catch(e => { console.error(e); process.exit(1); });
