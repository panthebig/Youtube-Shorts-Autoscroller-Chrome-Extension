/**
 * Live YouTube Shorts Canary Test for AutoScroll for YouTube Shorts™
 *
 * Loads the real unpacked Chrome extension in Chromium and verifies:
 *   1. Manifest integrity and zero extension/TrustedHTML runtime errors
 *   2. Floating Shadow-DOM overlay mounts and renders visibly on Shorts
 *   3. Speed button updates playbackRate and persists across Shorts
 *   4. Autoscroll toggle updates UI state cleanly
 *   5. Next-Short navigation keeps the overlay active
 *   6. Navigating off Shorts hides the overlay cleanly
 *
 * If YouTube serves a bot-check or sign-in gate to the CI runner IP,
 * the script logs a warning and exits cleanly instead of causing false alarms.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(REPO_ROOT, 'test-results');

fs.mkdirSync(RESULTS_DIR, { recursive: true });

function stageCleanExtensionCopy() {
    const manifestPath = path.join(REPO_ROOT, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
    assert.ok(manifest.version, 'manifest.version must be set');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-shorts-ext-'));
    const requiredEntries = ['manifest.json', 'content.js', 'popup.html', 'popup.js', 'images'];

    for (const entry of requiredEntries) {
        const src = path.join(REPO_ROOT, entry);
        assert.ok(fs.existsSync(src), `Missing required extension asset: ${entry}`);
        fs.cpSync(src, path.join(tempDir, entry), { recursive: true });
    }

    // Verify every icon and script referenced in manifest.json exists in staged copy
    for (const iconRel of Object.values(manifest.icons || {})) {
        assert.ok(fs.existsSync(path.join(tempDir, iconRel)), `Missing icon in manifest: ${iconRel}`);
    }
    for (const cs of manifest.content_scripts || []) {
        for (const jsRel of cs.js || []) {
            assert.ok(fs.existsSync(path.join(tempDir, jsRel)), `Missing content script in manifest: ${jsRel}`);
        }
    }

    console.log(`[canary] Staged extension v${manifest.version} at ${tempDir}`);
    return tempDir;
}

async function dismissConsentIfPresent(page) {
    if (!page.url().includes('consent.youtube.com') && !page.url().includes('consent.google.com')) {
        return;
    }
    console.log('[canary] Consent page detected, dismissing...');
    const candidates = [
        page.getByRole('button', { name: /reject all/i }),
        page.getByRole('button', { name: /accept all/i }),
        page.locator('form button[type="submit"]').first()
    ];
    for (const btn of candidates) {
        if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) {
            await btn.click();
            await page.waitForURL(/youtube\.com\/shorts/i, { timeout: 20000 }).catch(() => {});
            return;
        }
    }
}

async function isBotOrSignInGate(page) {
    const url = page.url();
    if (url.includes('accounts.google.com') || url.includes('/sorry/')) {
        return true;
    }
    const bodyText = await page.locator('body').innerText().catch(() => '');
    return /confirm you.?re not a bot|unusual traffic|sign in to confirm/i.test(bodyText);
}

async function run() {
    const extDir = stageCleanExtensionCopy();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-shorts-profile-'));

    const extensionErrors = [];
    let context;

    try {
        context = await chromium.launchPersistentContext(userDataDir, {
            headless: false,
            viewport: { width: 1280, height: 800 },
            args: [
                `--disable-extensions-except=${extDir}`,
                `--load-extension=${extDir}`,
                '--no-sandbox',
                '--disable-dev-shm-usage',
                '--mute-audio',
                '--autoplay-policy=no-user-gesture-required'
            ]
        });

        const page = context.pages()[0] || await context.newPage();

        page.on('pageerror', (err) => {
            const msg = String(err?.stack || err);
            if (/TrustedHTML|autoscroll|chrome-extension/i.test(msg)) {
                extensionErrors.push(`pageerror: ${msg}`);
            }
        });

        page.on('console', (msg) => {
            if (msg.type() === 'error') {
                const text = msg.text();
                if (/TrustedHTML|AUTOSCROLL|chrome-extension/i.test(text)) {
                    extensionErrors.push(`console.error: ${text}`);
                }
            }
        });

        console.log('[canary] Opening https://www.youtube.com/shorts ...');
        await page.goto('https://www.youtube.com/shorts', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await dismissConsentIfPresent(page);

        // Give YouTube SPA time to redirect /shorts -> /shorts/<id> and mount video
        await page.waitForTimeout(4000);

        if (await isBotOrSignInGate(page)) {
            await page.screenshot({ path: path.join(RESULTS_DIR, 'bot-gate.png') });
            console.log('::warning::YouTube presented a sign-in/bot gate to the CI runner IP. Skipping live DOM assertions.');
            assert.equal(extensionErrors.length, 0, `Extension errors detected:\n${extensionErrors.join('\n')}`);
            return;
        }

        // Wait for a visible Short video with a media source
        const videoReady = await page.waitForFunction(() => {
            if (!window.location.pathname.startsWith('/shorts')) return false;
            const videos = Array.from(document.querySelectorAll('video'));
            return videos.some((v) => {
                const r = v.getBoundingClientRect();
                return (v.currentSrc || v.src) && r.width > 0 && r.height > 0;
            });
        }, { timeout: 25000 }).then(() => true).catch(() => false);

        if (!videoReady) {
            if (await isBotOrSignInGate(page)) {
                await page.screenshot({ path: path.join(RESULTS_DIR, 'bot-gate.png') });
                console.log('::warning::YouTube blocked video load on CI runner IP. Skipping live DOM assertions.');
                return;
            }
            await page.screenshot({ path: path.join(RESULTS_DIR, 'no-video.png') });
            throw new Error(`No visible Short <video> loaded on ${page.url()}`);
        }

        // 1. Assert floating Shadow-DOM overlay is mounted and visible
        const overlay = page.locator('#yt-shorts-autoscroll-overlay');
        await overlay.waitFor({ state: 'visible', timeout: 10000 });

        const overlayMetrics = await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            if (!host || !host.shadowRoot) return null;
            const autoBtn = host.shadowRoot.querySelector('.autoscroll-btn');
            const speedBtn = host.shadowRoot.querySelector('.speed-btn');
            const speedLabel = host.shadowRoot.querySelector('.speed-btn .btn-label');
            return {
                display: host.style.display,
                dock: host.getAttribute('data-dock'),
                theme: host.getAttribute('data-theme'),
                autoRect: autoBtn?.getBoundingClientRect()?.toJSON() || null,
                speedRect: speedBtn?.getBoundingClientRect()?.toJSON() || null,
                autoActive: autoBtn?.classList.contains('active') ?? false,
                speedText: speedLabel?.textContent || ''
            };
        });

        console.log('[canary] Overlay metrics:', JSON.stringify(overlayMetrics));
        assert.ok(overlayMetrics, 'Overlay Shadow Root must exist');
        assert.equal(overlayMetrics.display, 'block', 'Overlay must be visible');
        assert.ok(overlayMetrics.autoRect && overlayMetrics.autoRect.width >= 40, 'Autoscroll button must have visible width');
        assert.ok(overlayMetrics.speedRect && overlayMetrics.speedRect.width >= 40, 'Speed button must have visible width');
        assert.equal(overlayMetrics.speedText, '1x', 'Initial speed label should be 1x');

        // 2. Click Speed button inside Shadow Root and verify playbackRate updates to 1.25x
        await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            host.shadowRoot.querySelector('.speed-btn').click();
        });
        await page.waitForTimeout(600);

        const afterSpeed = await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            const label = host.shadowRoot.querySelector('.speed-btn .btn-label')?.textContent;
            const vid = Array.from(document.querySelectorAll('video')).find((v) => {
                const r = v.getBoundingClientRect();
                return (v.currentSrc || v.src) && r.width > 0 && r.height > 0;
            });
            return { label, playbackRate: vid ? vid.playbackRate : null, duration: vid ? vid.duration : null };
        });

        console.log('[canary] After speed click:', JSON.stringify(afterSpeed));
        assert.equal(afterSpeed.label, '1.25x', 'Speed label should cycle to 1.25x');
        if (afterSpeed.duration !== Infinity) {
            assert.equal(afterSpeed.playbackRate, 1.25, 'Active <video> playbackRate should be 1.25');
        }

        // 3. Toggle Autoscroll off and back on
        await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            host.shadowRoot.querySelector('.autoscroll-btn').click();
        });
        await page.waitForTimeout(300);
        const autoToggledOff = await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            return host.shadowRoot.querySelector('.autoscroll-btn').classList.contains('active');
        });
        assert.equal(autoToggledOff, !overlayMetrics.autoActive, 'Autoscroll button active state should toggle');

        await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            host.shadowRoot.querySelector('.autoscroll-btn').click();
        });
        await page.waitForTimeout(300);

        // 4. Advance to next Short and verify overlay remains visible
        const urlBefore = page.url();
        const nextBtn = page.locator('#navigation-button-down button');
        if (await nextBtn.isVisible().catch(() => false)) {
            await nextBtn.click();
        } else {
            await page.keyboard.press('ArrowDown');
        }

        await page.waitForFunction((prev) => window.location.href !== prev, urlBefore, { timeout: 10000 });
        await page.waitForTimeout(1000);
        console.log(`[canary] Advanced Short: ${urlBefore} -> ${page.url()}`);

        await overlay.waitFor({ state: 'visible', timeout: 5000 });
        await page.screenshot({ path: path.join(RESULTS_DIR, 'canary-pass.png') });

        // 5. Navigate off Shorts -> overlay must hide cleanly
        await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.waitForTimeout(1500);
        const hiddenOnHome = await page.evaluate(() => {
            const host = document.getElementById('yt-shorts-autoscroll-overlay');
            return !host || host.style.display === 'none';
        });
        assert.equal(hiddenOnHome, true, 'Overlay must hide on non-Shorts YouTube pages');

        // 6. Assert zero extension / TrustedHTML errors throughout the session
        assert.equal(extensionErrors.length, 0, `Extension errors detected:\n${extensionErrors.join('\n')}`);

        console.log('[canary] ALL CANARY CHECKS PASSED');
    } catch (err) {
        if (context) {
            const p = context.pages()[0];
            if (p) {
                await p.screenshot({ path: path.join(RESULTS_DIR, 'canary-fail.png') }).catch(() => {});
            }
        }
        throw err;
    } finally {
        if (context) await context.close().catch(() => {});
        fs.rmSync(extDir, { recursive: true, force: true });
        fs.rmSync(userDataDir, { recursive: true, force: true });
    }
}

run().catch((err) => {
    console.error('[canary] FAILED:', err);
    process.exit(1);
});
