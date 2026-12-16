import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

export function resolveChromeExecutable() {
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

export async function startServer(rootDir, dataDir, transitionsDir, webDir) {
    const serverBin = path.join(rootDir, 'bin', 'streamdb-server');
    if (!fs.existsSync(serverBin)) {
        throw new Error(`Missing ${serverBin}; run "make server" first`);
    }
    const proc = spawn(
        serverBin,
        ['-addr', '127.0.0.1:0', '-data-dir', dataDir, '-transitions-dir', transitionsDir, '-web-dir', webDir],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const addr = await new Promise((resolve, reject) => {
        let stderr = '';
        let buf = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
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
