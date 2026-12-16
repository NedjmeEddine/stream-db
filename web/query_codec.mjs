export const TAG_NULL = 0;
export const TAG_INT64 = 1;
export const TAG_FLOAT64 = 2;
export const TAG_TEXT = 3;
export const TAG_BLOB = 4;

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;
const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER);
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeParams(params) {
    if (params === undefined || params === null) return new Uint8Array(0);
    if (!Array.isArray(params)) {
        throw new TypeError('params must be an array');
    }
    if (params.length === 0) return new Uint8Array(0);

    const encoded = [];
    let totalBytes = 4;

    for (const v of params) {
        if (v === null || v === undefined) {
            encoded.push({ tag: TAG_NULL });
            totalBytes += 1;
        } else if (typeof v === 'boolean') {
            encoded.push({ tag: TAG_INT64, value: v ? 1n : 0n });
            totalBytes += 9;
        } else if (typeof v === 'number') {
            if (Number.isSafeInteger(v) && !Object.is(v, -0)) {
                encoded.push({ tag: TAG_INT64, value: BigInt(v) });
            } else {
                encoded.push({ tag: TAG_FLOAT64, value: v });
            }
            totalBytes += 9;
        } else if (typeof v === 'bigint') {
            if (v < I64_MIN || v > I64_MAX) {
                throw new RangeError('bigint parameter outside signed 64-bit range');
            }
            encoded.push({ tag: TAG_INT64, value: v });
            totalBytes += 9;
        } else if (typeof v === 'string') {
            const bytes = textEncoder.encode(v);
            encoded.push({ tag: TAG_TEXT, bytes });
            totalBytes += 5 + bytes.length;
        } else if (v instanceof Uint8Array) {
            encoded.push({ tag: TAG_BLOB, bytes: v });
            totalBytes += 5 + v.length;
        } else {
            throw new TypeError(`unsupported parameter type: ${typeof v}`);
        }
    }

    const out = new Uint8Array(totalBytes);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    dv.setUint32(0, encoded.length, true);
    let off = 4;

    for (const item of encoded) {
        out[off++] = item.tag;
        if (item.tag === TAG_NULL) continue;
        if (item.tag === TAG_INT64) {
            dv.setBigInt64(off, item.value, true);
            off += 8;
        } else if (item.tag === TAG_FLOAT64) {
            dv.setFloat64(off, item.value, true);
            off += 8;
        } else {
            dv.setUint32(off, item.bytes.length, true);
            off += 4;
            out.set(item.bytes, off);
            off += item.bytes.length;
        }
    }

    return out;
}

export function decodeQueryResult(bytes) {
    if (!(bytes instanceof Uint8Array)) {
        throw new TypeError('result buffer must be a Uint8Array');
    }
    if (bytes.length < 8) {
        throw new Error('truncated query result header');
    }

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const isShared = typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer;
    const decodeUtf8 = (start, end) =>
        textDecoder.decode(isShared ? bytes.slice(start, end) : bytes.subarray(start, end));

    const requireBytes = (off, need) => {
        if (need < 0 || off + need > bytes.length) {
            throw new Error('truncated query result payload');
        }
    };

    const colCount = dv.getUint32(0, true);
    const rowCount = dv.getUint32(4, true);
    let off = 8;

    if (colCount * 4 > bytes.length - off) {
        throw new Error('truncated query result payload');
    }

    const columns = new Array(colCount);
    for (let c = 0; c < colCount; c++) {
        requireBytes(off, 4);
        const nlen = dv.getUint32(off, true);
        off += 4;
        requireBytes(off, nlen);
        columns[c] = decodeUtf8(off, off + nlen);
        off += nlen;
    }

    if (rowCount > 0 && (colCount === 0 || rowCount * colCount > bytes.length - off)) {
        throw new Error('truncated query result payload');
    }

    const rows = new Array(rowCount);
    const transferables = [];

    for (let r = 0; r < rowCount; r++) {
        const row = new Array(colCount);
        for (let c = 0; c < colCount; c++) {
            requireBytes(off, 1);
            const tag = bytes[off++];
            if (tag === TAG_NULL) {
                row[c] = null;
            } else if (tag === TAG_INT64) {
                requireBytes(off, 8);
                const val = dv.getBigInt64(off, true);
                off += 8;
                row[c] = (val >= SAFE_MIN && val <= SAFE_MAX) ? Number(val) : val;
            } else if (tag === TAG_FLOAT64) {
                requireBytes(off, 8);
                row[c] = dv.getFloat64(off, true);
                off += 8;
            } else if (tag === TAG_TEXT) {
                requireBytes(off, 4);
                const tlen = dv.getUint32(off, true);
                off += 4;
                requireBytes(off, tlen);
                row[c] = decodeUtf8(off, off + tlen);
                off += tlen;
            } else if (tag === TAG_BLOB) {
                requireBytes(off, 4);
                const blen = dv.getUint32(off, true);
                off += 4;
                requireBytes(off, blen);
                // Always copy to a non-shared ArrayBuffer so it can cross postMessage transfer lists.
                const copy = bytes.slice(off, off + blen);
                off += blen;
                row[c] = copy;
                transferables.push(copy.buffer);
            } else {
                throw new Error(`unknown result cell tag: ${tag}`);
            }
        }
        rows[r] = row;
    }

    if (off !== bytes.length) {
        throw new Error('trailing bytes in query result');
    }

    return { columns, rows, rowCount, transferables };
}
