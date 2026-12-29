'use strict';
// Run: node test/gtkwave.test.js   (opens a GTKWave window briefly; needs a display)
const assert = require('assert');
const path = require('path');
const { GtkWave, parseTclList } = require('../lib/gtkwave');

assert.deepStrictEqual(parseTclList('120 {tb.a tb.b[7:0]} {} x'), ['120', 'tb.a tb.b[7:0]', '', 'x']);

const wave = path.join(__dirname, '..', 'examples', 'counter', 'wave.vcd');
const g = new GtkWave(wave, { log: m => console.log('  log:', m) });
const timeout = setTimeout(() => { console.error('TIMEOUT'); g.dispose(); process.exit(1); }, 20000);

(async () => {
    const facs = await g.facNames();
    console.log('facs:', facs.length, facs.slice(0, 4).join(' '));
    assert.ok(facs.includes('tb.dut.u_cnt1.count[7:0]') || facs.includes('tb.dut.u_cnt1.count'));
    assert.strictEqual(await g.addSignals(['tb.dut.c0', 'tb.dut.c1', 'tb.dut.en']), '3');
    await g.setMarker(120);
    let p = await g.poll();
    console.log('poll:', JSON.stringify(p));
    assert.strictEqual(p.marker, 120);
    await g.highlight(['tb.dut.c1']);
    p = await g.poll();
    console.log('poll after highlight:', JSON.stringify(p));
    assert.deepStrictEqual(p.highlighted, ['tb.dut.c1']);
    const vals = await g.valuesAt(120, ['tb.dut.c0', 'tb.dut.c1', 'tb.dut.en', 'tb.nope']);
    console.log('values at 120:', vals);
    // c0 counts from t=25, reaching 10 at t=115; en = wrap | c0[0]
    assert.deepStrictEqual(vals.slice(0, 3), ['0x0A', '0x05', '0']);
    // Last change at or before a time, as activedriver.js asks
    const ch = await g.changesAt(120, ['tb.dut.c1', 'tb.nope']);
    console.log('changes at 120:', JSON.stringify(ch));
    assert.deepStrictEqual(ch, [{ time: 115, value: '0x05' }, null]);
    await assert.rejects(g.call('no_such_command'), /GTKWave/);
    console.log('PASS');
    clearTimeout(timeout);
    g.dispose();
})().catch(e => { console.error('FAIL', e); g.dispose(); process.exit(1); });
