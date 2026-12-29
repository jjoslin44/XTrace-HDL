'use strict';
// Run: node test/designdb.test.js   (uses examples/counter)
const assert = require('assert');
const path = require('path');
const { buildDesign } = require('../lib/designdb');

// The Verilator of the repository this folder sits in, else the one on the PATH
const VERILATOR = process.env.VERILATOR
    || [require('path').join(__dirname, '..', '..', 'bin', 'verilator')].find(f => require('fs').existsSync(f))
    || 'verilator';
const root = path.join(__dirname, '..', 'examples', 'counter');

const fmt = list => list.map(e => `${e.label}@${e.loc.line} -> ` +
    e.next.map(n => `${n.inst.path}.${n.var.name}(${n.role})`).join(' ')).sort();

buildDesign({ root, verilator: VERILATOR, top: 'tb', sources: ['rtl.sv', 'tb.sv'] }).then(db => {
    const paths = [...db.instances.keys()];
    console.log('instances:', paths.join(' '));
    assert.deepStrictEqual(paths.sort(), ['tb', 'tb.dut', 'tb.dut.u_cnt0', 'tb.dut.u_cnt0.u_add',
        'tb.dut.u_cnt1', 'tb.dut.u_cnt1.u_add'].sort());

    const cnt1 = db.instances.get('tb.dut.u_cnt1');
    const count = db.findVar(cnt1, 'count');
    assert.strictEqual(count.range, '7:0');
    assert.strictEqual(count.direction, 'OUTPUT');
    const d = fmt(db.drivers(cnt1, count));
    console.log('drivers of u_cnt1.count:\n  ' + d.join('\n  '));
    assert.deepStrictEqual(d, [
        'always_ff (<=)@18 -> tb.dut.u_cnt1.rst(control) tb.dut.u_cnt1.clk(clock)',
        'always_ff (<=)@19 -> tb.dut.u_cnt1.next(data) tb.dut.u_cnt1.rst(control) tb.dut.u_cnt1.en(control) tb.dut.u_cnt1.clk(clock)',
    ]);

    // An input port is driven from its parent's connection
    const en = db.findVar(cnt1, 'en');
    const de = fmt(db.drivers(cnt1, en));
    console.log('drivers of u_cnt1.en:', de);
    assert.deepStrictEqual(de, ['input from tb.dut@31 -> tb.dut.en(data)']);

    // A child's output drives the parent's signal
    const dut = db.instances.get('tb.dut');
    const dc0 = fmt(db.drivers(dut, db.findVar(dut, 'c0')));
    console.log('drivers of dut.c0:', dc0);
    assert.deepStrictEqual(dc0, ['output u_cnt0.count@30 -> tb.dut.u_cnt0.count(data)']);

    const lc0 = fmt(db.loads(dut, db.findVar(dut, 'c0')));
    console.log('loads of dut.c0:\n  ' + lc0.join('\n  '));
    assert.deepStrictEqual(lc0, ['always_comb (data)@33 -> tb.dut.en(data)', 'assign (data)@32 -> tb.dut.wrap(data)']);

    // count feeds the adder, and the parent through the output port
    const lcount = fmt(db.loads(cnt1, count));
    console.log('loads of u_cnt1.count:', lcount);
    assert.deepStrictEqual(lcount, ['input u_add.a@16 -> tb.dut.u_cnt1.u_add.a(data)', 'output to tb.dut@31 -> tb.dut.c1(data)']);

    const add = db.instances.get('tb.dut.u_cnt1.u_add');
    assert.strictEqual(db.moduleAt(add.module.loc.file, 6).origName, 'adder');
    assert.strictEqual(db.moduleAt(add.module.loc.file, 20).origName, 'counter');
    console.log('PASS');
}).catch(e => { console.error(e); process.exit(1); });
