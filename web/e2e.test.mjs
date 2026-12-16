import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function resolveChromeExecutable() {
    if (process.env.PLAYWRIGHT_CHROME_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROME_PATH)) {
        return process.env.PLAYWRIGHT_CHROME_PATH;
    }
    const pwDefault = chromium.executablePath();
    if (fs.existsSync(pwDefault)) return pwDefault;

    const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
    if (fs.existsSync(cacheDir)) {
        const candidates = fs
            .readdirSync(cacheDir)
            .filter((d) => d.startsWith('chromium-'))
            .sort()
            .reverse();
        for (const dir of candidates) {
            const p = path.join(cacheDir, dir, 'chrome-linux64', 'chrome');
            if (fs.existsSync(p)) return p;
        }
    }
    throw new Error('Could not find Playwright Chromium executable');
}

async function startServer(dataDir, transitionsDir, webDir) {
    const serverBin = path.join(rootDir, 'bin', 'streamdb-server');
    if (!fs.existsSync(serverBin)) {
        throw new Error(`Missing ${serverBin}; run "make server" first`);
    }
    const proc = spawn(
        serverBin,
        [
            '-addr', '127.0.0.1:0',
            '-data-dir', dataDir,
            '-transitions-dir', transitionsDir,
            '-web-dir', webDir,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const addr = await new Promise((resolve, reject) => {
        let stderr = '';
        let buf = '';
        const timer = setTimeout(() => {
            reject(new Error(`streamdb-server startup timeout; stderr=${stderr}`));
        }, 10000);

        proc.stdout.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const m = buf.match(/listening on (127\.0\.0\.1:\d+)/);
            if (m) {
                clearTimeout(timer);
                resolve(m[1]);
            }
        });
        proc.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });
        proc.on('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`streamdb-server exited early with ${code}; stderr=${stderr}`));
        });
    });

    return {
        baseUrl: `http://${addr}`,
        stop: async () => {
            if (proc.exitCode !== null) return;
            proc.kill('SIGTERM');
            await new Promise((resolve) => {
                proc.once('exit', resolve);
                setTimeout(() => {
                    try { proc.kill('SIGKILL'); } catch {}
                    resolve();
                }, 3000);
            });
        },
    };
}

async function launchPersistent(chromePath, userDataDir) {
    return chromium.launchPersistentContext(userDataDir, {
        executablePath: chromePath,
        headless: true,
        args: ['--no-sandbox', '--enable-features=SharedArrayBuffer'],
    });
}

function attachNetworkTracker(page) {
    let packResponses = 0;
    let packBytes = 0;
    const inflight = [];
    page.on('response', (resp) => {
        const url = resp.url();
        if (/\/pak_[^/]+\.bin(\?|$)/.test(url) && (resp.status() === 200 || resp.status() === 206)) {
            packResponses += 1;
            const p = resp.body().then((buf) => {
                packBytes += buf.byteLength;
            }).catch(() => {});
            inflight.push(p);
        }
    });
    return {
        reset() {
            packResponses = 0;
            packBytes = 0;
            inflight.length = 0;
        },
        async snapshot() {
            await Promise.all(inflight);
            return { packResponses, packBytes };
        },
    };
}

async function run() {
    const chromePath = resolveChromeExecutable();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'streamdb-e2e-'));
    const transDir = path.join(tmpRoot, 'transitions');
    const profile1 = path.join(tmpRoot, 'profile1');
    const profile2 = path.join(tmpRoot, 'profile2');
    fs.mkdirSync(transDir, { recursive: true });
    fs.mkdirSync(profile1, { recursive: true });
    fs.mkdirSync(profile2, { recursive: true });

    const server = await startServer(
        path.join(rootDir, 'data'),
        transDir,
        path.join(rootDir, 'web'),
    );

    const consoleErrors = [];
    let ctx1;
    let ctx2;

    try {
        // 1-5: Isolation, SQL correctness, <10% cold point lookup, warm OPFS reload, multi-DB switch
        ctx1 = await launchPersistent(chromePath, profile1);
        const page = await ctx1.newPage();
        page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
        page.on('console', (msg) => {
            if (msg.type() === 'error') consoleErrors.push(`console.error: ${msg.text()}`);
        });

        const net = attachNetworkTracker(page);
        await page.goto(`${server.baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.__streamdb), null, { timeout: 20000 });

        // 1. Cross-origin isolation + SAB
        const envCheck = await page.evaluate(() => ({
            isolated: window.crossOriginIsolated,
            hasSab: typeof SharedArrayBuffer === 'function',
        }));
        assert.equal(envCheck.isolated, true, 'page must be crossOriginIsolated');
        assert.equal(envCheck.hasSab, true, 'SharedArrayBuffer must be available');

        // 3. Cold point lookup (< 10% of totalDbBytes) via playground UI
        await page.click('#run-btn');
        await page.waitForFunction(
            () => document.querySelector('#results td') !== null &&
                document.getElementById('query-meta').textContent.includes('1 row(s)'),
            null,
            { timeout: 20000 },
        );

        const coldPoint = await page.evaluate(async () => {
            const stats = await window.__streamdb.getStats();
            return {
                rowText: document.querySelector('#results tbody tr').textContent,
                stats,
            };
        });
        const coldNet = await net.snapshot();
        assert.ok(coldPoint.rowText.includes('SKU-004242'), `unexpected point row: ${coldPoint.rowText}`);
        assert.equal(coldPoint.stats.opfsMode, 'persistent', 'first persistent context should use OPFS');
        assert.ok(coldPoint.stats.totalDbBytes >= 13 * 1024 * 1024, 'expected ~15 MB demo DB');
        const ratio = coldPoint.stats.bytesTransferred / coldPoint.stats.totalDbBytes;
        assert.ok(
            ratio < 0.10,
            `cold point lookup exceeded 10%: ${coldPoint.stats.bytesTransferred} / ${coldPoint.stats.totalDbBytes} (${(ratio * 100).toFixed(2)}%)`,
        );
        const netRatio = coldNet.packBytes / coldPoint.stats.totalDbBytes;
        assert.ok(
            netRatio < 0.10,
            `Playwright network listener saw >=10% pack bytes: ${coldNet.packBytes} / ${coldPoint.stats.totalDbBytes}`,
        );
        console.log(
            `[PASS] AC-6.1 cold point lookup: HUD=${(ratio * 100).toFixed(2)}% (${coldPoint.stats.bytesTransferred}B), wire=${coldNet.packBytes}B in ${coldNet.packResponses} reqs`,
        );

        // 2. Correctness checks: Range + JOIN, FTS5 MATCH, 0x00..0xFF BLOB, parameter binding + BigInt
        const sqlChecks = await page.evaluate(async () => {
            const db = window.__streamdb;
            const joinRes = await db.query(
                "SELECT p.sku, COUNT(e.id) AS ev_cnt " +
                "FROM products p JOIN events e ON e.product_id = p.id " +
                "WHERE p.category = 'optics' AND p.price_cents BETWEEN 1000 AND 5000 " +
                "GROUP BY p.id ORDER BY p.id LIMIT 5",
            );
            const ftsRes = await db.query(
                "SELECT product_id, title FROM docs_fts WHERE docs_fts MATCH 'quantum' ORDER BY product_id LIMIT 5",
            );
            const blobRes = await db.query(
                "SELECT data FROM binary_assets WHERE name = ?",
                ['byte_ramp_256'],
            );
            const bigRes = await db.query("SELECT 9007199254740993 AS big_val");
            const blob = blobRes.rows[0][0];
            return {
                joinRows: joinRes.rowCount,
                firstJoinSku: joinRes.rows[0][0],
                ftsRows: ftsRes.rowCount,
                ftsFirstId: ftsRes.rows[0][0],
                isUint8: blob instanceof Uint8Array,
                blobArray: Array.from(blob),
                bigIsBigInt: typeof bigRes.rows[0][0] === 'bigint',
                bigStr: String(bigRes.rows[0][0]),
            };
        });
        assert.equal(sqlChecks.joinRows, 5);
        assert.match(sqlChecks.firstJoinSku, /^SKU-\d{6}$/);
        assert.equal(sqlChecks.ftsRows, 5);
        assert.equal(sqlChecks.ftsFirstId, 10);
        assert.equal(sqlChecks.isUint8, true);
        assert.deepEqual(sqlChecks.blobArray, Array.from({ length: 256 }, (_, i) => i));
        assert.equal(sqlChecks.bigIsBigInt, true);
        assert.equal(sqlChecks.bigStr, '9007199254740993');
        console.log('[PASS] AC-6.1 SQL correctness: point SELECT, range+JOIN, FTS5 MATCH, 0x00..0xFF BLOB, BigInt');

        // Run point lookup again cleanly and close DB so OPFS cache is flushed before reload
        await page.evaluate(async () => {
            await window.__streamdb.query('SELECT id, sku FROM products WHERE id = 4242');
            await window.__streamdb.close();
            window.__streamdb = null;
        });

        // 4. Warm page reload hits OPFS with 0 pack HTTP 206 requests
        net.reset();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Boolean(window.__streamdb), null, { timeout: 20000 });
        await page.click('#run-btn');
        await page.waitForFunction(
            () => document.querySelector('#results td') !== null &&
                document.getElementById('query-meta').textContent.includes('1 row(s)'),
            null,
            { timeout: 20000 },
        );
        const warmStats = await page.evaluate(() => window.__streamdb.getStats());
        const warmNet = await net.snapshot();
        assert.ok(warmStats.l2OpfsHits > 0, `expected l2OpfsHits > 0 on reload, got ${warmStats.l2OpfsHits}`);
        assert.equal(warmStats.bytesTransferred, 0, `expected 0 bytesTransferred on reload, got ${warmStats.bytesTransferred}`);
        assert.equal(warmStats.packRequests, 0, `expected 0 packRequests on reload, got ${warmStats.packRequests}`);
        assert.equal(warmNet.packResponses, 0, `expected 0 wire pack responses on reload, got ${warmNet.packResponses}`);
        console.log(`[PASS] AC-6.2 warm reload: l2OpfsHits=${warmStats.l2OpfsHits}, 0 pack HTTP 206 requests`);

        // 5. Multi-DB OPFS isolation: demo -> secondary -> demo (0 pack requests on reopen)
        await page.selectOption('#db-select', 'secondary');
        await page.waitForFunction(
            () => document.getElementById('db-status').textContent === 'Connected: secondary',
            null,
            { timeout: 20000 },
        );
        const secCheck = await page.evaluate(() => window.__streamdb.query("SELECT tag, body FROM notes WHERE tag = 'secondary-check'"));
        assert.deepEqual(secCheck.rows, [['secondary-check', 'isolated-opfs-ok']]);

        net.reset();
        await page.selectOption('#db-select', 'demo');
        await page.waitForFunction(
            () => document.getElementById('db-status').textContent === 'Connected: demo',
            null,
            { timeout: 20000 },
        );
        await page.click('#run-btn');
        await page.waitForFunction(
            () => document.querySelector('#results td') !== null &&
                document.getElementById('query-meta').textContent.includes('1 row(s)'),
            null,
            { timeout: 20000 },
        );
        const switchStats = await page.evaluate(() => window.__streamdb.getStats());
        const switchNet = await net.snapshot();
        assert.ok(switchStats.l2OpfsHits > 0, `expected l2OpfsHits > 0 reopening demo, got ${switchStats.l2OpfsHits}`);
        assert.equal(switchStats.bytesTransferred, 0);
        assert.equal(switchStats.packRequests, 0);
        assert.equal(switchNet.packResponses, 0, `reopening demo after secondary hit network packs: ${switchNet.packResponses}`);
        await page.evaluate(() => window.__streamdb.close());
        console.log(`[PASS] AC-6.2 multi-DB OPFS isolation (demo -> secondary -> demo): l2OpfsHits=${switchStats.l2OpfsHits}, 0 pack fetches`);
        await ctx1.close();
        ctx1 = null;

        // 6. Simulated 404 pack surfaces BuildRotatedError cleanly without hanging or corrupt rows
        ctx2 = await launchPersistent(chromePath, profile2);
        const page2 = await ctx2.newPage();
        await page2.goto(`${server.baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
        await page2.waitForFunction(() => Boolean(window.__streamdb), null, { timeout: 20000 });

        await ctx2.route('**/db/demo/pak_*.bin', (route) => route.fulfill({ status: 404, body: 'gone' }));

        const rotResult = await page2.evaluate(async () => {
            try {
                const r = await window.__streamdb.query("SELECT COUNT(*) FROM events WHERE payload LIKE '%nonexistent-needle%'");
                return { unexpectedlySucceeded: true, r };
            } catch (err) {
                return {
                    unexpectedlySucceeded: false,
                    name: err.name,
                    code: err.code,
                };
            }
        });
        assert.equal(rotResult.unexpectedlySucceeded, false, '404 pack fetch must fail instead of returning corrupt rows');
        assert.equal(rotResult.code, 'BUILD_ROTATED', `expected BUILD_ROTATED, got ${JSON.stringify(rotResult)}`);
        assert.equal(rotResult.name, 'BuildRotatedError');
        await page2.waitForFunction(
            () => document.getElementById('rotation-banner').classList.contains('visible'),
            null,
            { timeout: 5000 },
        );
        await page2.evaluate(() => window.__streamdb.close());
        console.log('[PASS] AC-6.2 simulated 404 pack surfaced BuildRotatedError (BUILD_ROTATED) cleanly');
        await ctx2.close();
        ctx2 = null;

        assert.deepEqual(consoleErrors, [], `unexpected browser console/page errors: ${consoleErrors.join('; ')}`);
    } finally {
        if (ctx1) await ctx1.close().catch(() => {});
        if (ctx2) await ctx2.close().catch(() => {});
        await server.stop();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

run().catch((err) => {
    console.error('E2E FAILED:', err);
    process.exit(1);
});
