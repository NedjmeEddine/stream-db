import test from 'node:test';
import assert from 'node:assert/strict';
import {
    TAG_NULL,
    TAG_INT64,
    TAG_FLOAT64,
    TAG_TEXT,
    TAG_BLOB,
    encodeParams,
    decodeQueryResult,
} from './query_codec.mjs';

function buildWireResult(columns, rows) {
    const enc = new TextEncoder();
    const parts = [];
    const hdr = new ArrayBuffer(8);
    const hdv = new DataView(hdr);
    hdv.setUint32(0, columns.length, true);
    hdv.setUint32(4, rows.length, true);
    parts.push(new Uint8Array(hdr));

    for (const name of columns) {
        const nb = enc.encode(name);
        const lb = new Uint8Array(4);
        new DataView(lb.buffer).setUint32(0, nb.length, true);
        parts.push(lb, nb);
    }

    for (const row of rows) {
        for (const cell of row) {
            const tb = new Uint8Array([cell.tag]);
            parts.push(tb);
            if (cell.tag === TAG_NULL) {
                continue;
            } else if (cell.tag === TAG_INT64) {
                const ab = new ArrayBuffer(8);
                new DataView(ab).setBigInt64(0, cell.value, true);
                parts.push(new Uint8Array(ab));
            } else if (cell.tag === TAG_FLOAT64) {
                const ab = new ArrayBuffer(8);
                new DataView(ab).setFloat64(0, cell.value, true);
                parts.push(new Uint8Array(ab));
            } else if (cell.tag === TAG_TEXT) {
                const bytes = enc.encode(cell.value);
                const lb = new Uint8Array(4);
                new DataView(lb.buffer).setUint32(0, bytes.length, true);
                parts.push(lb, bytes);
            } else if (cell.tag === TAG_BLOB) {
                const lb = new Uint8Array(4);
                new DataView(lb.buffer).setUint32(0, cell.value.length, true);
                parts.push(lb, cell.value);
            }
        }
    }

    const total = parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
        out.set(p, off);
        off += p.length;
    }
    return out;
}

test('encodeParams handles empty, primitive, unsafe bigint, UTF-8, and binary BLOB params', () => {
    assert.equal(encodeParams().length, 0);
    assert.equal(encodeParams(null).length, 0);
    assert.equal(encodeParams([]).length, 0);

    const blob = new Uint8Array([0x00, 0x7f, 0x80, 0xff]);
    const big = 9007199254740993n; // 2^53 + 1
    const encoded = encodeParams([null, 42, big, -3.25, 'café 🚀', blob, true]);
    const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);

    assert.equal(dv.getUint32(0, true), 7);
    let off = 4;

    assert.equal(encoded[off++], TAG_NULL);

    assert.equal(encoded[off++], TAG_INT64);
    assert.equal(dv.getBigInt64(off, true), 42n);
    off += 8;

    assert.equal(encoded[off++], TAG_INT64);
    assert.equal(dv.getBigInt64(off, true), big);
    off += 8;

    assert.equal(encoded[off++], TAG_FLOAT64);
    assert.equal(dv.getFloat64(off, true), -3.25);
    off += 8;

    assert.equal(encoded[off++], TAG_TEXT);
    const tlen = dv.getUint32(off, true);
    off += 4;
    assert.equal(new TextDecoder().decode(encoded.subarray(off, off + tlen)), 'café 🚀');
    off += tlen;

    assert.equal(encoded[off++], TAG_BLOB);
    const blen = dv.getUint32(off, true);
    off += 4;
    assert.deepEqual(encoded.subarray(off, off + blen), blob);
    off += blen;

    assert.equal(encoded[off++], TAG_INT64);
    assert.equal(dv.getBigInt64(off, true), 1n);
    off += 8;

    assert.equal(off, encoded.length);
});

test('encodeParams rejects invalid types and out-of-range bigints', () => {
    assert.throws(() => encodeParams({ a: 1 }), TypeError);
    assert.throws(() => encodeParams([{}]), TypeError);
    assert.throws(() => encodeParams([1n << 64n]), RangeError);
});

test('decodeQueryResult decodes all 5 types including SharedArrayBuffer-backed view with offset', () => {
    const allBytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) allBytes[i] = i;

    const wire = buildWireResult(
        ['c_null', 'c_safe', 'c_big', 'c_real', 'c_text', 'c_blob'],
        [
            [
                { tag: TAG_NULL },
                { tag: TAG_INT64, value: 123n },
                { tag: TAG_INT64, value: -9007199254740993n },
                { tag: TAG_FLOAT64, value: 2.5 },
                { tag: TAG_TEXT, value: 'héllo 🌍' },
                { tag: TAG_BLOB, value: allBytes },
            ],
        ]
    );

    // Place inside a SharedArrayBuffer at a non-zero byte offset (like wasmMemory.buffer)
    const sab = new SharedArrayBuffer(wire.length + 17);
    const view = new Uint8Array(sab, 17, wire.length);
    view.set(wire);

    const res = decodeQueryResult(view);
    assert.deepEqual(res.columns, ['c_null', 'c_safe', 'c_big', 'c_real', 'c_text', 'c_blob']);
    assert.equal(res.rowCount, 1);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0][0], null);
    assert.equal(res.rows[0][1], 123);
    assert.equal(typeof res.rows[0][1], 'number');
    assert.equal(res.rows[0][2], -9007199254740993n);
    assert.equal(typeof res.rows[0][2], 'bigint');
    assert.equal(res.rows[0][3], 2.5);
    assert.equal(res.rows[0][4], 'héllo 🌍');
    assert.ok(res.rows[0][5] instanceof Uint8Array);
    assert.ok(res.rows[0][5].buffer instanceof ArrayBuffer);
    assert.deepEqual(res.rows[0][5], allBytes);
    assert.deepEqual(res.transferables, [res.rows[0][5].buffer]);
});

test('decodeQueryResult handles zero rows and rejects truncated buffers', () => {
    const emptyWire = buildWireResult(['id', 'name'], []);
    const empty = decodeQueryResult(emptyWire);
    assert.deepEqual(empty.columns, ['id', 'name']);
    assert.equal(empty.rowCount, 0);
    assert.deepEqual(empty.rows, []);
    assert.deepEqual(empty.transferables, []);

    assert.throws(() => decodeQueryResult(new Uint8Array(4)));
    assert.throws(() => decodeQueryResult(emptyWire.subarray(0, emptyWire.length - 1)));

    // Corrupt 8-byte headers with inflated counts must fail upfront without giant allocations
    const hugeRows = new Uint8Array([0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]);
    const zeroColsWithRows = new Uint8Array([0, 0, 0, 0, 10, 0, 0, 0]);
    const hugeCols = new Uint8Array([0xff, 0xff, 0xff, 0x7f, 0, 0, 0, 0]);
    assert.throws(() => decodeQueryResult(hugeRows), /truncated/);
    assert.throws(() => decodeQueryResult(zeroColsWithRows), /truncated/);
    assert.throws(() => decodeQueryResult(hugeCols), /truncated/);
});
