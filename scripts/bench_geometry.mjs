import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const PAGE_SIZES = [4096, 8192, 65536];
const TRIALS = Number(process.env.BENCH_TRIALS || 5);

const WORKLOADS = [
    {
        name: 'point_lookup',
        sql: 'SELECT id, sku, category, price_cents, description FROM products WHERE id = 4242',
        verify: (res) => {
            assert.equal(res.rowCount, 1);
            assert.equal(res.rows[0][1], 'SKU-004242');
        },
    },
    {
        name: 'range_join',
        sql: "SELECT p.sku, COUNT(e.id) AS ev_cnt FROM products p JOIN events e ON e.product_id = p.id WHERE p.category = 'optics' AND p.price_cents BETWEEN 1000 AND 5000 GROUP BY p.id ORDER BY p.id LIMIT 10",
        verify: (res) => {
            assert.equal(res.rowCount, 10);
            assert.ok(Number(res.rows[0][1]) > 0);
        },
    },
    {
        name: 'fts5_match',
        sql: "SELECT product_id, title, body FROM docs_fts WHERE docs_fts MATCH 'quantum' ORDER BY product_id LIMIT 10",
        verify: (res) => {
            assert.equal(res.rowCount, 10);
            assert.equal(res.rows[0][0], 10);
        },
    },
];

function resolveChromeExecutable() {
    if (process.env.PLAYWRIGHT_CHROME_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROME_PATH)) {
        return process.env.PLAYWRIGHT_CHROME_PATH;
    }
    const pwDefault = chromium.executablePath();
    if (fs.existsSync(pwDefault)) return pwDefault;
    const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
    for (const dir of fs.readdirSync(cacheDir).filter((d) => d.startsWith('chromium-')).sort().reverse()) {
        const p = path.join(cacheDir, dir, 'chrome-linux64', 'chrome');
        if (fs.existsSync(p)) return p;
    }
    throw new Error('Could not find Playwright Chromium executable');
}

function median(vals) {
    const sorted = [...vals].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function rangeStr(vals, digits = 1) {
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    return `${min.toFixed(digits)}..${max.toFixed(digits)}`;
}

async function startServer(dataDir, transitionsDir, webDir) {
    const proc = spawn(
        path.join(rootDir, 'bin', 'streamdb-server'),
        ['-addr', '127.0.0.1:0', '-data-dir', dataDir, '-transitions-dir', transitionsDir, '-web-dir', webDir],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const addr = await new Promise((resolve, reject) => {
        let buf = '';
        let err = '';
        const timer = setTimeout(() => reject(new Error(`server timeout: ${err}`)), 10000);
        proc.stdout.on('data', (d) => {
            buf += d.toString('utf8');
            const m = buf.match(/listening on (127\.0\.0\.1:\d+)/);
            if (m) { clearTimeout(timer); resolve(m[1]); }
        });
        proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
    });
    return {
        baseUrl: `http://${addr}`,
        stop: async () => {
            if (proc.exitCode !== null) return;
            proc.kill('SIGTERM');
            await new Promise((r) => { proc.once('exit', r); setTimeout(r, 2000); });
        },
    };
}

async function run() {
    const markovPack = path.join(rootDir, 'bin', 'markov-pack');
    const genScript = path.join(rootDir, 'scripts', 'gen_sample_db.py');
    if (!fs.existsSync(markovPack)) throw new Error('Run "make server" first');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'streamdb-bench-'));
    const dataDir = path.join(tmpRoot, 'data');
    const transDir = path.join(tmpRoot, 'transitions');
    const profileDir = path.join(tmpRoot, 'chrome-profile');
    fs.mkdirSync(path.join(dataDir, 'db'), { recursive: true });
    fs.mkdirSync(transDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'catalog.json'), '{"databases":[]}\n');

    for (const ps of PAGE_SIZES) {
        const dbId = `p${ps}`;
        const rawDir = path.join(tmpRoot, 'raw', dbId);
        const outDir = path.join(dataDir, 'db', dbId);
        fs.mkdirSync(rawDir, { recursive: true });
        fs.mkdirSync(outDir, { recursive: true });
        execFileSync('python3', [genScript, '--profile', 'demo', '--page-size', String(ps), '--out', path.join(rawDir, 'db.sqlite')]);
        execFileSync(markovPack, ['-in-dir', rawDir, '-out-dir', outDir, '-block-shift', '16']);
    }

    const server = await startServer(dataDir, transDir, path.join(rootDir, 'web'));
    const chromePath = resolveChromeExecutable();
    const ctx = await chromium.launchPersistentContext(profileDir, {
        executablePath: chromePath,
        headless: true,
        args: ['--no-sandbox', '--enable-features=SharedArrayBuffer'],
    });

    const results = new Map();
    for (const ps of PAGE_SIZES) {
        for (const w of WORKLOADS) {
            results.set(`${ps}:${w.name}`, []);
        }
    }

    try {
        const page = await ctx.newPage();
        await page.goto(`${server.baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });

        // Interleave trials across page sizes so OS cache / thermal jitter affects all equally
        for (let t = 0; t < TRIALS; t++) {
            for (const ps of PAGE_SIZES) {
                const dbId = `p${ps}`;
                for (const w of WORKLOADS) {
                    const out = await page.evaluate(async ({ dbId, sql }) => {
                        const root = await navigator.storage.getDirectory();
                        await root.removeEntry(`cache_${dbId}.opfs`).catch(() => {});

                        const { StreamDB } = await import('/streamdb_client.mjs');
                        const tOpen = performance.now();
                        const db = await StreamDB.open({ dbId });
                        try {
                            const tQ = performance.now();
                            const res = await db.query(sql);
                            const queryMs = performance.now() - tQ;
                            const totalMs = performance.now() - tOpen;
                            const stats = await db.getStats();
                            return { res, queryMs, totalMs, stats };
                        } finally {
                            await db.close();
                        }
                    }, { dbId, sql: w.sql });

                    w.verify(out.res);
                    assert.ok(out.stats.bytesTransferred > 0, `${dbId}:${w.name} transferred 0 bytes (not cold!)`);
                    assert.equal(out.stats.l2OpfsHits, 0, `${dbId}:${w.name} had OPFS hits on cold run`);

                    results.get(`${ps}:${w.name}`).push({
                        totalDbBytes: out.stats.totalDbBytes,
                        bytesTransferred: out.stats.bytesTransferred,
                        packRequests: out.stats.packRequests,
                        l1Misses: out.stats.l1Misses,
                        stallMs: out.stats.totalStallNs / 1e6,
                        queryMs: out.queryMs,
                        totalMs: out.totalMs,
                    });
                }
            }
        }

        console.log(`\nPage-Size Geometry Bake-Off (${TRIALS} alternating cold trials per cell, blockShift=16 / 64 KiB blocks, localhost server)`);
        console.log('| Workload | Page Size | DB Bytes | Median Xfer (Bytes / %) | Pack Reqs | L1 Misses | Stall ms (med [min..max]) | Query ms (med [min..max]) |');
        console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
        for (const w of WORKLOADS) {
            for (const ps of PAGE_SIZES) {
                const samples = results.get(`${ps}:${w.name}`);
                const dbBytes = samples[0].totalDbBytes;
                const xfer = median(samples.map((s) => s.bytesTransferred));
                const pct = ((xfer / dbBytes) * 100).toFixed(2);
                const reqs = median(samples.map((s) => s.packRequests));
                const misses = median(samples.map((s) => s.l1Misses));
                const stalls = samples.map((s) => s.stallMs);
                const qms = samples.map((s) => s.queryMs);
                console.log(
                    `| ${w.name} | ${ps} | ${dbBytes} | ${xfer} (${pct}%) | ${reqs} | ${misses} | ${median(stalls).toFixed(2)} [${rangeStr(stalls, 2)}] | ${median(qms).toFixed(1)} [${rangeStr(qms, 1)}] |`,
                );
            }
        }
    } finally {
        await ctx.close().catch(() => {});
        await server.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

run().catch((err) => {
    console.error('BENCH FAILED:', err);
    process.exit(1);
});
