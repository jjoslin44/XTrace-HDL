'use strict';
// Evaluate a Verilator JSON expression from signal values, as BigInt.  Anything it cannot
// decide (an X or Z value, an operator it does not know, a signal not in the waveform) is
// undefined, which callers treat as unknown rather than guessing.

// '8'hff', '1'h1', '32'sh8', '4'b1x01' -> BigInt, or undefined with X/Z bits
function parseConst(name) {
    const m = /^(\d+)'s?([hbdo])([0-9a-fA-FxXzZ_?]+)$/.exec(name || '');
    if (!m) return undefined;
    const digits = m[3].replace(/_/g, '');
    if (/[xXzZ?]/.test(digits)) return undefined;
    const prefix = { h: '0x', b: '0b', o: '0o', d: '' }[m[2]];
    try {
        return BigInt(prefix + digits);
    } catch (e) {
        return undefined;
    }
}

// A value as GTKWave prints it: '0x0A', '1', '0101', '0x1x' -> BigInt or undefined
function parseWaveValue(s) {
    if (s === undefined || s === null || s === '') return undefined;
    if (/^0x[0-9a-fA-F]+$/.test(s)) return BigInt(s);
    if (/^[01]+$/.test(s)) return BigInt('0b' + s);
    if (/^-?\d+(\.\d+)?$/.test(s) && s.includes('.')) return undefined;  // Real
    return undefined;  // X, Z, strings
}

const mask = w => (1n << BigInt(w)) - 1n;

// env: { width(dtypeAddr) -> bits, value(varAddr) -> BigInt | undefined }
function evaluate(node, env) {
    if (!node) return undefined;
    const w = env.width(node.dtypep);
    const one = f => {
        const a = evaluate((node.lhsp || [])[0], env);
        return a === undefined ? undefined : f(a);
    };
    const two = f => {
        const a = evaluate((node.lhsp || [])[0], env);
        const b = evaluate((node.rhsp || [])[0], env);
        return a === undefined || b === undefined ? undefined : f(a, b);
    };
    const bool = x => (x ? 1n : 0n);
    switch (node.type) {
    case 'CONST': return parseConst(node.name);
    case 'VARREF': return env.value(node.varp);
    case 'NOT': return one(a => ~a & mask(w));
    case 'LOGNOT': return one(a => bool(a === 0n));
    case 'NEGATE': return one(a => -a & mask(w));
    case 'REDOR': return one(a => bool(a !== 0n));
    case 'REDAND': {
        const sub = (node.lhsp || [])[0];
        return one(a => bool(a === mask(env.width(sub && sub.dtypep))));
    }
    case 'REDXOR': return one(a => { let p = 0n; for (; a; a >>= 1n) p ^= a & 1n; return p; });
    case 'EXTEND': case 'EXTENDS': case 'CCAST': case 'CAST': return one(a => a & mask(w));
    case 'AND': return two((a, b) => a & b);
    case 'OR': return two((a, b) => a | b);
    case 'XOR': return two((a, b) => a ^ b);
    case 'ADD': return two((a, b) => (a + b) & mask(w));
    case 'SUB': return two((a, b) => (a - b) & mask(w));
    case 'MUL': return two((a, b) => (a * b) & mask(w));
    case 'SHIFTL': return two((a, b) => (a << b) & mask(w));
    case 'SHIFTR': return two((a, b) => a >> b);
    case 'EQ': case 'EQCASE': case 'EQWILD': return two((a, b) => bool(a === b));
    case 'NEQ': case 'NEQCASE': case 'NEQWILD': return two((a, b) => bool(a !== b));
    case 'LT': return two((a, b) => bool(a < b));
    case 'LTE': return two((a, b) => bool(a <= b));
    case 'GT': return two((a, b) => bool(a > b));
    case 'GTE': return two((a, b) => bool(a >= b));
    case 'LOGAND': {
        // Decided by a false side alone, as an unknown other side does not matter
        const a = evaluate((node.lhsp || [])[0], env);
        if (a === 0n) return 0n;
        const b = evaluate((node.rhsp || [])[0], env);
        if (b === 0n) return 0n;
        return a === undefined || b === undefined ? undefined : 1n;
    }
    case 'LOGOR': {
        const a = evaluate((node.lhsp || [])[0], env);
        if (a !== undefined && a !== 0n) return 1n;
        const b = evaluate((node.rhsp || [])[0], env);
        if (b !== undefined && b !== 0n) return 1n;
        return a === undefined || b === undefined ? undefined : 0n;
    }
    case 'COND': {
        const c = evaluate((node.condp || [])[0], env);
        if (c === undefined) return undefined;
        return evaluate(((c ? node.thenp : node.elsep) || [])[0], env);
    }
    case 'SEL': {
        const from = evaluate((node.fromp || [])[0], env);
        const lsb = evaluate((node.lsbp || [])[0], env);
        if (from === undefined || lsb === undefined) return undefined;
        return (from >> lsb) & mask(node.widthConst || w);
    }
    case 'CONCAT': {
        const rhs = (node.rhsp || [])[0];
        return two((a, b) => (a << BigInt(env.width(rhs && rhs.dtypep))) | b);
    }
    default: return undefined;
    }
}

module.exports = { evaluate, parseConst, parseWaveValue };
