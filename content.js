/**
 * content.js (v12)
 * Future-proof AutoScroll, Playback Speed, Skip Long Shorts, and Anti-Doomscroll
 * controller for YouTube Shorts.
 *
 * Architecture:
 *   1. Video-first discovery (with open Shadow-DOM traversal fallback): locates
 *      the active HTML5 `<video>` directly by visibility & playback state.
 *   2. Collision-aware Floating Shadow-DOM toolbar: mounts in an isolated Shadow
 *      Root aligned above YouTube's action bar (with video-rect fallbacks and
 *      60fps layout transition tracking; zero Trusted Types `innerHTML` usage).
 *   3. Event-driven video hooks: reacts to `ratechange`, `canplay`, `durationchange`,
 *      `timeupdate`, `ended`, and `play` (skips live streams where duration=Infinity).
 *   4. 5-tier selector-free navigation cascade: visible `#navigation-button-down` →
 *      `ArrowDown` keydown → scrollable-ancestor `scrollBy` → `WheelEvent` → hidden button.
 *   5. Zero-overhead SPA lifecycle + self-cleanup: sleeps on non-Shorts pages,
 *      detects route changes via Navigation API, YouTube events, `<title>`, and
 *      post-click checks, and cleanly tears down if extension context invalidates.
 */

(() => {
    if (window.__ytShortsAutoscrollLoaded) return;
    window.__ytShortsAutoscrollLoaded = true;

    // --- CONFIGURATION & STATE ---
    const SPEED_OPTIONS = [1, 1.25, 1.5, 2];
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const AUTO_SCROLL_ICON_PATH = 'M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z M7.41 14.59 12 19.17l4.59-4.58L18 16l-6 6-6-6 1.41-1.41z';
    const SPEED_ICON_PATH = 'M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z';
    const LOCK_ICON_PATH = 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8zm-1-13h2v6h-2V7zm0 8h2v2h-2v-2z';
    const DEFAULT_SETTINGS = {
        autoscrollEnabled: true,
        speedIndex: 0,
        skipLongEnabled: false,
        skipLongMaxSeconds: 120,
        doomscrollEnabled: false,
        doomscrollMode: 'shorts',
        doomscrollShortsLimit: 20,
        doomscrollTimeLimit: 15
    };
    const LAYOUT_TRANSITION_PROPS = new Set([
        'right', 'left', 'top', 'bottom', 'transform', 'translate',
        'margin-left', 'margin-right', 'padding-left', 'padding-right',
        'width', 'flex-basis', 'inset-inline-start', 'inset-inline-end'
    ]);

    let autoscrollEnabled = true;
    let currentSpeedIndex = 0; // Default: 1x
    let skipLongEnabled = false;
    let skipLongMaxSeconds = 120;

    // Anti-Doomscroll settings (synced) & daily usage (local)
    let doomscrollEnabled = false;
    let doomscrollMode = 'shorts'; // 'shorts' | 'time'
    let doomscrollShortsLimit = 20;
    let doomscrollTimeLimit = 15; // minutes
    let usageLoaded = false;
    let doomscrollUsage = { date: '', shortsIds: [], secondsWatched: 0, locked: false };
    let lastTimerTickMs = 0;
    let lastUsagePersistMs = 0;
    let doomscrollLockActive = false;
    let lockBlockerController = null;

    let shortsModeActive = false;
    let tornDown = false;
    let boundVideo = null;
    let globalListenersController = null;
    let videoListenersController = null;
    let videoResizeObserver = null;
    let layoutResizeObserver = null;
    let shortsDomObserver = null;
    let themeObserver = null;
    let titleObserver = null;
    let storageChangeHandler = null;
    let heartbeatInterval = null;
    let resizeSettleTimer1 = null;
    let resizeSettleTimer2 = null;
    let syncScheduled = false;
    let positionScheduled = false;
    let endWatchRafId = null;
    let transitionTrackRafId = null;
    let transitionTrackUntil = 0;

    let lastScrolledKey = null;
    let lastScrollTimestamp = 0;
    let lastTrackedKey = null;
    let lastTrackedTime = 0;

    // Floating Shadow-DOM overlay elements
    let overlayHost = null;
    let counterWrapEl = null;
    let counterTextEl = null;
    let counterBarFillEl = null;
    let autoscrollBtnEl = null;
    let speedBtnEl = null;
    let speedLabelEl = null;

    // Full-screen Anti-Doomscroll Shorts lock overlay elements
    let lockOverlayHost = null;
    let lockStatsEl = null;

    // --- EXTENSION CONTEXT SAFETY ---

    function isExtensionContextValid() {
        try {
            return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
        } catch {
            return false;
        }
    }

    function teardownExtension() {
        if (tornDown) return;
        tornDown = true;
        deactivateShortsMode();
        if (globalListenersController) {
            globalListenersController.abort();
            globalListenersController = null;
        }
        if (titleObserver) {
            titleObserver.disconnect();
            titleObserver = null;
        }
        if (storageChangeHandler && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
            try {
                chrome.storage.onChanged.removeListener(storageChangeHandler);
            } catch {
                // Ignore if context is already invalidated
            }
            storageChangeHandler = null;
        }
        if (overlayHost && overlayHost.parentElement) {
            overlayHost.parentElement.removeChild(overlayHost);
        }
        overlayHost = null;
        if (lockOverlayHost && lockOverlayHost.parentElement) {
            lockOverlayHost.parentElement.removeChild(lockOverlayHost);
        }
        lockOverlayHost = null;
    }

    function safeStorageGet(defaults, cb) {
        if (!isExtensionContextValid()) {
            teardownExtension();
            return;
        }
        try {
            chrome.storage.sync.get(defaults, (data) => {
                if (!isExtensionContextValid() || chrome.runtime.lastError) return;
                cb(data);
            });
        } catch {
            teardownExtension();
        }
    }

    function safeStorageSet(values) {
        if (!isExtensionContextValid()) {
            teardownExtension();
            return;
        }
        try {
            chrome.storage.sync.set(values);
        } catch {
            teardownExtension();
        }
    }

    function safeLocalGet(defaults, cb) {
        if (!isExtensionContextValid() || !chrome.storage || !chrome.storage.local) {
            return;
        }
        try {
            chrome.storage.local.get(defaults, (data) => {
                if (!isExtensionContextValid() || chrome.runtime.lastError) return;
                cb(data);
            });
        } catch {
            teardownExtension();
        }
    }

    function safeLocalSet(values) {
        if (!isExtensionContextValid() || !chrome.storage || !chrome.storage.local) {
            return;
        }
        try {
            chrome.storage.local.set(values);
        } catch {
            teardownExtension();
        }
    }

    // --- ANTI-DOOMSCROLL HELPERS ---

    function getTodayKey() {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    function formatMinutesSeconds(totalSeconds) {
        const sec = Math.max(0, Math.floor(totalSeconds));
        const mins = Math.floor(sec / 60);
        const rem = sec % 60;
        return `${mins}:${String(rem).padStart(2, '0')}`;
    }

    function getCurrentShortId() {
        const match = window.location.pathname.match(/^\/shorts\/([^/?#]+)/);
        return match ? match[1] : null;
    }

    function normalizeUsage(raw) {
        const today = getTodayKey();
        if (!raw || raw.date !== today) {
            return { date: today, shortsIds: [], secondsWatched: 0, locked: false };
        }
        return {
            date: today,
            shortsIds: Array.isArray(raw.shortsIds) ? raw.shortsIds.slice(-500) : [],
            secondsWatched: Number.isFinite(raw.secondsWatched) ? raw.secondsWatched : 0,
            locked: Boolean(raw.locked)
        };
    }

    function ensureTodayUsage() {
        const today = getTodayKey();
        if (doomscrollUsage.date !== today) {
            doomscrollUsage = { date: today, shortsIds: [], secondsWatched: 0, locked: false };
            if (usageLoaded) {
                saveDoomscrollUsage(true);
            }
        }
    }

    function saveDoomscrollUsage(force = false) {
        if (!usageLoaded) return;
        const now = Date.now();
        if (!force && (now - lastUsagePersistMs) < 5000) return;
        lastUsagePersistMs = now;
        safeLocalSet({
            doomscrollUsage: {
                date: doomscrollUsage.date,
                shortsIds: doomscrollUsage.shortsIds,
                secondsWatched: Math.floor(doomscrollUsage.secondsWatched),
                locked: Boolean(doomscrollUsage.locked)
            }
        });
    }

    function isDoomscrollLocked() {
        if (!doomscrollEnabled || !usageLoaded) return false;
        ensureTodayUsage();
        if (doomscrollMode === 'time') {
            const limitSec = Math.max(1, doomscrollTimeLimit * 60);
            return doomscrollUsage.secondsWatched >= limitSec;
        }
        const limitCount = Math.max(1, doomscrollShortsLimit);
        if (doomscrollUsage.shortsIds.length > limitCount) return true;
        if (doomscrollUsage.shortsIds.length < limitCount) return false;
        return Boolean(doomscrollUsage.locked);
    }

    function pauseShortsVideos() {
        const videos = findVideosDeep(document);
        for (const v of videos) {
            try {
                if (!v.paused) v.pause();
            } catch {
                // Ignore media errors on detached videos
            }
        }
    }

    function updateLockOverlayText() {
        if (!lockStatsEl) return;
        ensureTodayUsage();
        if (doomscrollMode === 'time') {
            const limitSec = Math.max(1, Math.round(doomscrollTimeLimit * 60));
            const limitLabel = Number.isInteger(doomscrollTimeLimit)
                ? `${doomscrollTimeLimit} min`
                : formatMinutesSeconds(limitSec);
            const watchedLabel = formatMinutesSeconds(doomscrollUsage.secondsWatched);
            lockStatsEl.textContent = `You reached your ${limitLabel} daily Shorts limit (${watchedLabel} watched today). You can still search or watch regular videos.`;
        } else {
            const watchedCount = doomscrollUsage.shortsIds.length;
            lockStatsEl.textContent = `You reached your daily limit of ${doomscrollShortsLimit} Shorts (${watchedCount} watched today). You can still search or watch regular videos.`;
        }
    }

    function ensureLockOverlayMounted() {
        const mountTarget = document.fullscreenElement || document.body || document.documentElement;
        if (!mountTarget) return;

        if (!lockOverlayHost) {
            lockOverlayHost = document.createElement('div');
            lockOverlayHost.id = 'yt-shorts-doomscroll-lock';
            // Keep YouTube's top 56px header (search bar + Home logo) accessible above this canvas
            lockOverlayHost.style.cssText = 'position:fixed;top:56px;left:0;right:0;bottom:0;z-index:2010;display:none;';

            const shadow = lockOverlayHost.attachShadow({ mode: 'open' });

            const style = document.createElement('style');
            style.textContent = `
                :host {
                    position: fixed;
                    top: 56px;
                    left: 0;
                    right: 0;
                    bottom: 0;
                    z-index: 2010;
                    font-family: "Roboto", "Arial", sans-serif;
                    box-sizing: border-box;
                }

                .canvas {
                    width: 100%;
                    height: 100%;
                    display: flex;
                    align-items: flex-start;
                    justify-content: center;
                    padding: 72px 24px 24px;
                    box-sizing: border-box;
                    background: #0f0f0f;
                }

                .notice {
                    width: 100%;
                    max-width: 520px;
                    padding: 24px;
                    border-radius: 12px;
                    background: #212121;
                    border: 1px solid rgba(255, 255, 255, 0.1);
                    box-sizing: border-box;
                    color: #f1f1f1;
                }

                .header {
                    display: flex;
                    align-items: center;
                    gap: 12px;
                    margin-bottom: 10px;
                }

                .icon {
                    width: 24px;
                    height: 24px;
                    flex-shrink: 0;
                    color: #aaaaaa;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                }

                .icon svg {
                    width: 24px;
                    height: 24px;
                    fill: currentColor;
                }

                h2 {
                    margin: 0;
                    font-size: 20px;
                    font-weight: 700;
                    line-height: 28px;
                    color: #f1f1f1;
                }

                .stats {
                    margin: 0 0 20px;
                    font-size: 14px;
                    font-weight: 400;
                    line-height: 20px;
                    color: #aaaaaa;
                }

                .actions {
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                    flex-wrap: wrap;
                    gap: 12px;
                }

                .home-btn {
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                    height: 36px;
                    padding: 0 16px;
                    border-radius: 18px;
                    border: none;
                    background: #f1f1f1;
                    color: #0f0f0f;
                    font-family: "Roboto", "Arial", sans-serif;
                    font-size: 14px;
                    font-weight: 500;
                    line-height: 36px;
                    cursor: pointer;
                    transition: background-color 0.15s ease;
                }

                .home-btn:hover {
                    background: #d9d9d9;
                }

                .home-btn:active {
                    background: #cccccc;
                }

                .meta {
                    font-size: 12px;
                    line-height: 18px;
                    color: #717171;
                }

                /* Light Mode — native YouTube light tokens */
                :host([data-theme="light"]) .canvas {
                    background: #ffffff;
                }

                :host([data-theme="light"]) .notice {
                    background: #f8f8f8;
                    border-color: rgba(0, 0, 0, 0.1);
                    color: #0f0f0f;
                }

                :host([data-theme="light"]) .icon {
                    color: #606060;
                }

                :host([data-theme="light"]) h2 {
                    color: #0f0f0f;
                }

                :host([data-theme="light"]) .stats {
                    color: #606060;
                }

                :host([data-theme="light"]) .home-btn {
                    background: #0f0f0f;
                    color: #ffffff;
                }

                :host([data-theme="light"]) .home-btn:hover {
                    background: #272727;
                }

                :host([data-theme="light"]) .meta {
                    color: #606060;
                }
            `;

            const canvas = document.createElement('div');
            canvas.className = 'canvas';

            const notice = document.createElement('div');
            notice.className = 'notice';

            const header = document.createElement('div');
            header.className = 'header';

            const icon = document.createElement('div');
            icon.className = 'icon';
            icon.appendChild(createSvgIcon(LOCK_ICON_PATH));

            const title = document.createElement('h2');
            title.textContent = 'Shorts paused for today';

            header.appendChild(icon);
            header.appendChild(title);

            lockStatsEl = document.createElement('p');
            lockStatsEl.className = 'stats';

            const actions = document.createElement('div');
            actions.className = 'actions';

            const homeBtn = document.createElement('button');
            homeBtn.type = 'button';
            homeBtn.className = 'home-btn';
            homeBtn.textContent = 'Go to Home';
            homeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                clearDoomscrollLock();
                const logo = document.querySelector('a#logo');
                if (logo) {
                    logo.click();
                    setTimeout(() => {
                        if (isOnShortsPage()) {
                            window.location.assign('https://www.youtube.com/');
                        }
                    }, 350);
                } else {
                    window.location.assign('https://www.youtube.com/');
                }
            });

            const meta = document.createElement('span');
            meta.className = 'meta';
            meta.textContent = 'Resets at midnight · Change in extension popup';

            actions.appendChild(homeBtn);
            actions.appendChild(meta);

            notice.appendChild(header);
            notice.appendChild(lockStatsEl);
            notice.appendChild(actions);
            canvas.appendChild(notice);

            shadow.appendChild(style);
            shadow.appendChild(canvas);
        }

        if (lockOverlayHost.parentElement !== mountTarget) {
            mountTarget.appendChild(lockOverlayHost);
        }
    }

    function updateLockOverlayLayout() {
        if (!lockOverlayHost || lockOverlayHost.style.display === 'none') return;
        const pageMgr = document.querySelector('#page-manager');
        const leftInset = pageMgr ? Math.max(0, Math.min(300, Math.round(pageMgr.getBoundingClientRect().left))) : 0;
        lockOverlayHost.style.left = `${leftInset}px`;
        lockOverlayHost.setAttribute('data-theme', document.documentElement.hasAttribute('dark') ? 'dark' : 'light');
    }

    function enforceDoomscrollLock() {
        if (tornDown || !isOnShortsPage() || !isDoomscrollLocked()) {
            clearDoomscrollLock();
            return;
        }

        stopEndWatchRaf();
        hideOverlay();
        pauseShortsVideos();

        if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
            document.exitFullscreen().catch(() => {});
        }

        ensureLockOverlayMounted();
        updateLockOverlayText();
        if (lockOverlayHost) {
            lockOverlayHost.style.display = 'block';
            updateLockOverlayLayout();
        }

        if (!doomscrollLockActive) {
            doomscrollLockActive = true;
            lockBlockerController = new AbortController();
            const { signal } = lockBlockerController;

            const blockPlay = (e) => {
                if (!doomscrollLockActive || !isOnShortsPage()) return;
                if (e.target && e.target.tagName === 'VIDEO' && !e.target.paused) {
                    try {
                        e.target.pause();
                    } catch {
                        // Ignore
                    }
                }
            };

            const blockInput = (e) => {
                if (!doomscrollLockActive || !isOnShortsPage()) return;
                if (lockOverlayHost && (e.target === lockOverlayHost || (e.composedPath && e.composedPath().includes(lockOverlayHost)))) {
                    return;
                }
                // Still allow scrolling YouTube's left Subscriptions/Guide sidebar to browse normal channels
                if (e.target && e.target.closest && e.target.closest('tp-yt-app-drawer, #guide, ytd-mini-guide-renderer')) {
                    return;
                }
                e.stopImmediatePropagation();
                e.preventDefault();
            };

            const blockKeys = (e) => {
                if (!doomscrollLockActive || !isOnShortsPage()) return;
                // Allow typing freely in YouTube's top search bar!
                if (isUserTyping()) return;
                const blocked = ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Spacebar', 'k', 'K', 'j', 'J', 'l', 'L'];
                if (blocked.includes(e.key)) {
                    e.stopImmediatePropagation();
                    e.preventDefault();
                }
            };

            document.addEventListener('play', blockPlay, { capture: true, signal });
            document.addEventListener('playing', blockPlay, { capture: true, signal });
            window.addEventListener('wheel', blockInput, { capture: true, passive: false, signal });
            window.addEventListener('touchmove', blockInput, { capture: true, passive: false, signal });
            window.addEventListener('keydown', blockKeys, { capture: true, signal });
        }
    }

    function clearDoomscrollLock() {
        doomscrollLockActive = false;
        if (lockBlockerController) {
            lockBlockerController.abort();
            lockBlockerController = null;
        }
        if (lockOverlayHost) {
            lockOverlayHost.style.display = 'none';
        }
    }

    function lockDoomscrollNow() {
        ensureTodayUsage();
        doomscrollUsage.locked = true;
        saveDoomscrollUsage(true);
        enforceDoomscrollLock();
    }

    function hasWatchedEnoughToCount(video) {
        if (!video || !video.isConnected || video.paused) return false;
        if (!Number.isFinite(video.duration) || video.duration <= 0) {
            return video.currentTime >= 3;
        }
        const minWatchSec = Math.min(3, video.duration * 0.5);
        return video.currentTime >= minWatchSec;
    }

    function recordCurrentShortIfNeeded() {
        if (!usageLoaded || !doomscrollEnabled || !shortsModeActive || !isOnShortsPage()) return;
        ensureTodayUsage();
        if (isDoomscrollLocked()) {
            enforceDoomscrollLock();
            return;
        }
        // Never count auto-skipped long Shorts (or Shorts still waiting for duration when Skip Long is on)
        if (skipLongEnabled && (!boundVideo || !Number.isFinite(boundVideo.duration) || shouldAutoSkipLongShort(boundVideo))) {
            return;
        }
        const shortId = getCurrentShortId();
        if (!shortId) return;
        if (!doomscrollUsage.shortsIds.includes(shortId)) {
            if (doomscrollMode === 'shorts' && doomscrollUsage.shortsIds.length >= Math.max(1, doomscrollShortsLimit)) {
                // User already watched all allowed Shorts today and navigated to another Short -> lock immediately
                lockDoomscrollNow();
                return;
            }
            // Don't count Shorts that the user skips quickly (< 3s, or < 50% for very short clips)
            if (!hasWatchedEnoughToCount(boundVideo)) {
                return;
            }
            doomscrollUsage.shortsIds.push(shortId);
            if (doomscrollUsage.shortsIds.length > 500) {
                doomscrollUsage.shortsIds = doomscrollUsage.shortsIds.slice(-500);
            }
            saveDoomscrollUsage(true);
            updateOverlayUI();
        }
    }

    function tickDoomscrollTimer() {
        const now = Date.now();
        const prev = lastTimerTickMs || now;
        lastTimerTickMs = now;

        if (!usageLoaded || !doomscrollEnabled || !shortsModeActive || !isOnShortsPage()) return;
        ensureTodayUsage();

        if (isDoomscrollLocked()) {
            enforceDoomscrollLock();
            return;
        }

        if (!document.hidden && boundVideo && !boundVideo.paused && !boundVideo.ended) {
            const deltaSec = Math.min(2, Math.max(0, (now - prev) / 1000));
            doomscrollUsage.secondsWatched += deltaSec;

            if (doomscrollMode === 'time' && doomscrollUsage.secondsWatched >= Math.max(1, doomscrollTimeLimit * 60)) {
                lockDoomscrollNow();
                return;
            }

            updateOverlayUI();
            saveDoomscrollUsage(false);
        }
    }

    // --- GENERAL HELPERS ---

    function isOnShortsPage() {
        return window.location.pathname.startsWith('/shorts');
    }

    function isVisibleInViewport(el) {
        if (!el || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            rect.right > 0 &&
            rect.left < window.innerWidth
        );
    }

    function isUserTyping() {
        const activeEl = document.activeElement;
        if (!activeEl) return false;
        return (
            activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA' ||
            activeEl.isContentEditable
        );
    }

    function isEngagementPanelOpen() {
        // 1. Expanded Shorts panels (Comments, Description, Transcript)
        const panels = document.querySelectorAll(
            'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]'
        );
        for (const panel of panels) {
            if (isVisibleInViewport(panel)) return true;
        }

        // 2. Open modal dialogs & action menus (Share, Save to playlist, Report, More menu)
        const popups = document.querySelectorAll(
            'tp-yt-paper-dialog, yt-dialog-view-model, [role="dialog"][aria-modal="true"], ytd-popup-container tp-yt-iron-dropdown'
        );
        for (const el of popups) {
            if (!el || el === lockOverlayHost || el.getAttribute('aria-hidden') === 'true') continue;
            const cs = window.getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
            const r = el.getBoundingClientRect();
            if (r.width > 80 && r.height > 60 && isVisibleInViewport(el)) {
                return true;
            }
        }
        return false;
    }

    function parseRgbBrightness(colorStr) {
        const match = colorStr && colorStr.match(/[\d.]+/g);
        if (!match || match.length < 3) return null;
        const alpha = match.length >= 4 ? Number(match[3]) : 1;
        if (alpha <= 0.1) return null;
        return Number(match[0]) + Number(match[1]) + Number(match[2]);
    }

    function detectDarkTheme(x, y) {
        // 1. If a visible native Shorts action button exists, match its foreground luminance
        //    (handles YouTube Light Mode with dark Shorts theater/ambient backdrops).
        const nativeBtn = document.querySelector('reel-action-bar-view-model button, #actions button');
        if (nativeBtn && isVisibleInViewport(nativeBtn)) {
            const fgBrightness = parseRgbBrightness(window.getComputedStyle(nativeBtn).color);
            if (fgBrightness !== null) {
                return fgBrightness >= 380; // Light icon text => dark surface behind it
            }
        }

        // 2. Sample actual opaque background behind the overlay coordinates
        if (typeof x === 'number' && typeof y === 'number' && typeof document.elementsFromPoint === 'function') {
            const px = Math.min(Math.max(0, x + 24), window.innerWidth - 1);
            const py = Math.min(Math.max(0, y + 24), window.innerHeight - 1);
            for (const el of document.elementsFromPoint(px, py)) {
                if (!el || el === overlayHost || (overlayHost && overlayHost.contains && overlayHost.contains(el))) {
                    continue;
                }
                const bgBrightness = parseRgbBrightness(window.getComputedStyle(el).backgroundColor);
                if (bgBrightness !== null) {
                    return bgBrightness < 380;
                }
            }
        }

        // 3. Fallback: <html> dark attribute or page background luminance
        if (document.documentElement.hasAttribute('dark')) return true;
        for (const el of [document.documentElement, document.body, document.querySelector('ytd-app')]) {
            if (!el) continue;
            const bgBrightness = parseRgbBrightness(window.getComputedStyle(el).backgroundColor);
            if (bgBrightness !== null) return bgBrightness < 380;
        }
        return false;
    }

    function createSvgIcon(pathD) {
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        svg.setAttribute('focusable', 'false');

        const g = document.createElementNS(SVG_NS, 'g');
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', pathD);

        g.appendChild(path);
        svg.appendChild(g);
        return svg;
    }

    // --- FLOATING SHADOW-DOM OVERLAY ---

    function createOverlayButton(className, title, iconPathD, labelText) {
        const wrapper = document.createElement('div');
        wrapper.className = `btn-wrap ${className}`;
        wrapper.title = title;

        const button = document.createElement('button');
        button.className = 'btn-circle';
        button.type = 'button';
        button.setAttribute('aria-label', title);

        const iconDiv = document.createElement('div');
        iconDiv.className = 'btn-icon';
        iconDiv.appendChild(createSvgIcon(iconPathD));

        button.appendChild(iconDiv);
        wrapper.appendChild(button);

        const label = document.createElement('span');
        label.className = 'btn-label';
        label.textContent = labelText;
        wrapper.appendChild(label);

        return { wrapper, button, label };
    }

    function ensureOverlayMounted() {
        const mountTarget = document.fullscreenElement || document.body || document.documentElement;
        if (!mountTarget) return;

        if (!overlayHost) {
            overlayHost = document.createElement('div');
            overlayHost.id = 'yt-shorts-autoscroll-overlay';
            overlayHost.style.cssText = 'position:fixed;top:0;left:0;z-index:2000;display:none;pointer-events:none;';

            const shadow = overlayHost.attachShadow({ mode: 'open' });

            const style = document.createElement('style');
            style.textContent = `
                :host {
                    position: fixed;
                    z-index: 2000;
                    pointer-events: none;
                    font-family: "Roboto", "Arial", sans-serif;
                    line-height: normal;
                    box-sizing: border-box;
                }

                .toolbar {
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    gap: 0;
                    pointer-events: auto;
                    user-select: none;
                    -webkit-user-select: none;
                }

                :host([data-dock="inside"]) .btn-circle {
                    background-color: rgba(0, 0, 0, 0.42);
                }

                :host([data-dock="inside"]) .btn-circle:hover {
                    background-color: rgba(0, 0, 0, 0.6);
                }

                :host([data-dock="inside"]) .btn-label {
                    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
                }

                .btn-wrap {
                    width: 48px;
                    height: 78px;
                    display: flex;
                    flex-direction: column;
                    align-items: center;
                    justify-content: flex-start;
                    cursor: pointer;
                }

                .btn-circle {
                    width: 48px;
                    height: 48px;
                    border-radius: 50%;
                    border: none;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    cursor: pointer;
                    padding: 0;
                    outline: none;
                    transition: background-color 0.2s ease, color 0.2s ease, transform 0.1s ease;
                    background-color: rgba(225, 225, 229, 0.1);
                    color: #f1f1f1;
                }

                .btn-circle:hover {
                    background-color: rgba(255, 255, 255, 0.2);
                }

                .btn-circle:active {
                    transform: scale(0.92);
                }

                .btn-icon {
                    width: 24px;
                    height: 24px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    pointer-events: none;
                }

                .btn-icon svg {
                    width: 24px;
                    height: 24px;
                    fill: currentColor;
                }

                .btn-label {
                    font-size: 13px;
                    font-weight: 500;
                    margin-top: 4px;
                    line-height: 16px;
                    text-align: center;
                    color: #f1f1f1;
                    pointer-events: none;
                }

                /* Light Mode when docked outside the video on the white page background */
                :host([data-theme="light"][data-dock="outside"]) .btn-circle {
                    background-color: rgba(0, 0, 0, 0.06);
                    color: #0f0f0f;
                }

                :host([data-theme="light"][data-dock="outside"]) .btn-circle:hover {
                    background-color: rgba(0, 0, 0, 0.12);
                }

                :host([data-theme="light"][data-dock="outside"]) .btn-label {
                    color: #0f0f0f;
                }

                /* Active state (Dark / Inside video) */
                .btn-wrap.active .btn-circle {
                    background-color: rgba(62, 166, 255, 0.3);
                    color: #3ea6ff;
                }

                .btn-wrap.active .btn-circle:hover {
                    background-color: rgba(62, 166, 255, 0.45);
                }

                .btn-wrap.active .btn-label {
                    color: #3ea6ff;
                }

                /* Active state (Inside video over bright/dark frames) */
                :host([data-dock="inside"]) .btn-wrap.active .btn-circle {
                    background-color: rgba(15, 25, 40, 0.58);
                    box-shadow: inset 0 0 0 1.5px rgba(62, 166, 255, 0.6);
                    color: #3ea6ff;
                }

                :host([data-dock="inside"]) .btn-wrap.active .btn-circle:hover {
                    background-color: rgba(15, 25, 40, 0.74);
                }

                /* Active state (Light Mode outside video) */
                :host([data-theme="light"][data-dock="outside"]) .btn-wrap.active .btn-circle {
                    background-color: rgba(6, 95, 212, 0.14);
                    color: #065fd4;
                }

                :host([data-theme="light"][data-dock="outside"]) .btn-wrap.active .btn-circle:hover {
                    background-color: rgba(6, 95, 212, 0.22);
                }

                :host([data-theme="light"][data-dock="outside"]) .btn-wrap.active .btn-label {
                    color: #065fd4;
                }

                /* Subtle Anti-Doomscroll session counter above Scroll button */
                .doomscroll-counter {
                    width: 48px;
                    height: 30px;
                    display: none;
                    flex-direction: column;
                    align-items: center;
                    justify-content: center;
                    gap: 4px;
                    margin-bottom: 4px;
                    cursor: default;
                }

                .doomscroll-counter.visible {
                    display: flex;
                }

                .doomscroll-counter__text {
                    font-size: 11px;
                    font-weight: 600;
                    line-height: 1;
                    letter-spacing: 0.01em;
                    color: rgba(241, 241, 241, 0.85);
                    white-space: nowrap;
                }

                .doomscroll-counter__track {
                    width: 34px;
                    height: 3px;
                    border-radius: 999px;
                    background: rgba(255, 255, 255, 0.22);
                    overflow: hidden;
                }

                .doomscroll-counter__fill {
                    height: 100%;
                    width: 0%;
                    border-radius: 999px;
                    background: #3ea6ff;
                    transition: width 0.25s ease, background-color 0.25s ease;
                }

                .doomscroll-counter.warn .doomscroll-counter__text {
                    color: #ffb74d;
                }

                .doomscroll-counter.warn .doomscroll-counter__fill {
                    background: #ffb74d;
                }

                :host([data-dock="inside"]) .doomscroll-counter__text {
                    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
                }

                :host([data-theme="light"][data-dock="outside"]) .doomscroll-counter__text {
                    color: rgba(15, 15, 15, 0.8);
                }

                :host([data-theme="light"][data-dock="outside"]) .doomscroll-counter__track {
                    background: rgba(0, 0, 0, 0.14);
                }

                :host([data-theme="light"][data-dock="outside"]) .doomscroll-counter__fill {
                    background: #065fd4;
                }

                :host([data-theme="light"][data-dock="outside"]) .doomscroll-counter.warn .doomscroll-counter__text {
                    color: #b45309;
                }

                :host([data-theme="light"][data-dock="outside"]) .doomscroll-counter.warn .doomscroll-counter__fill {
                    background: #d97706;
                }

                /* Slightly tighter vertical rhythm on medium-height laptop viewports so buttons stay above Like */
                :host([data-compact="true"]) .btn-wrap {
                    height: 68px;
                }

                :host([data-compact="true"]) .btn-label {
                    margin-top: 2px;
                }

                :host([data-compact="true"]) .doomscroll-counter {
                    height: 24px;
                    gap: 2px;
                    margin-bottom: 2px;
                }
            `;

            const toolbar = document.createElement('div');
            toolbar.className = 'toolbar';

            // Prevent rapid clicks from bubbling to YouTube's player (play/pause/fullscreen)
            const stopEvent = (e) => e.stopPropagation();
            toolbar.addEventListener('pointerdown', stopEvent);
            toolbar.addEventListener('mousedown', stopEvent);
            toolbar.addEventListener('dblclick', stopEvent);

            // Subtle Anti-Doomscroll counter (visible only when Anti-Doomscroll is enabled)
            counterWrapEl = document.createElement('div');
            counterWrapEl.className = 'doomscroll-counter';
            counterTextEl = document.createElement('span');
            counterTextEl.className = 'doomscroll-counter__text';
            const counterTrack = document.createElement('div');
            counterTrack.className = 'doomscroll-counter__track';
            counterBarFillEl = document.createElement('div');
            counterBarFillEl.className = 'doomscroll-counter__fill';
            counterTrack.appendChild(counterBarFillEl);
            counterWrapEl.appendChild(counterTextEl);
            counterWrapEl.appendChild(counterTrack);

            const autoBtn = createOverlayButton('autoscroll-btn', 'Toggle Autoscroll', AUTO_SCROLL_ICON_PATH, 'Scroll');
            autoscrollBtnEl = autoBtn.wrapper;
            autoBtn.wrapper.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                safeStorageSet({ autoscrollEnabled: !autoscrollEnabled });
            });

            const speedBtn = createOverlayButton('speed-btn', 'Change Playback Speed', SPEED_ICON_PATH, '1x');
            speedBtnEl = speedBtn.wrapper;
            speedLabelEl = speedBtn.label;
            speedBtn.wrapper.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                const nextIndex = (currentSpeedIndex + 1) % SPEED_OPTIONS.length;
                safeStorageSet({ speedIndex: nextIndex });
            });

            toolbar.appendChild(counterWrapEl);
            toolbar.appendChild(autoBtn.wrapper);
            toolbar.appendChild(speedBtn.wrapper);
            shadow.appendChild(style);
            shadow.appendChild(toolbar);

            updateOverlayUI();
        }

        if (overlayHost.parentElement !== mountTarget) {
            mountTarget.appendChild(overlayHost);
        }
    }

    function getToolbarHeight(compact = false) {
        if (compact) {
            return doomscrollEnabled ? 162 : 136;
        }
        return doomscrollEnabled ? 190 : 156;
    }

    function updateOverlayUI(x, y) {
        if (lockOverlayHost) {
            lockOverlayHost.setAttribute('data-theme', document.documentElement.hasAttribute('dark') ? 'dark' : 'light');
        }
        if (!overlayHost) return;
        overlayHost.setAttribute('data-theme', detectDarkTheme(x, y) ? 'dark' : 'light');

        if (autoscrollBtnEl) {
            autoscrollBtnEl.classList.toggle('active', autoscrollEnabled);
        }
        if (speedBtnEl && speedLabelEl) {
            const speed = SPEED_OPTIONS[currentSpeedIndex];
            speedLabelEl.textContent = `${speed}x`;
            speedBtnEl.classList.toggle('active', currentSpeedIndex > 0);
        }
        if (counterWrapEl && counterTextEl && counterBarFillEl) {
            counterWrapEl.classList.toggle('visible', doomscrollEnabled);
            if (doomscrollEnabled) {
                ensureTodayUsage();
                let ratio = 0;
                if (doomscrollMode === 'time') {
                    const limitSec = Math.max(1, doomscrollTimeLimit * 60);
                    const watched = doomscrollUsage.secondsWatched;
                    ratio = Math.min(1, watched / limitSec);
                    counterTextEl.textContent = formatMinutesSeconds(watched);
                    counterWrapEl.title = `Anti-Doomscroll: ${formatMinutesSeconds(watched)} / ${formatMinutesSeconds(limitSec)} today`;
                } else {
                    const limit = Math.max(1, doomscrollShortsLimit);
                    const watched = doomscrollUsage.shortsIds.length;
                    ratio = Math.min(1, watched / limit);
                    counterTextEl.textContent = `${watched}/${limit}`;
                    counterWrapEl.title = `Anti-Doomscroll: ${watched} / ${limit} Shorts today`;
                }
                counterBarFillEl.style.width = `${Math.round(ratio * 100)}%`;
                counterWrapEl.classList.toggle('warn', ratio >= 0.8);
            }
        }
    }

    function hideOverlay() {
        if (overlayHost) {
            overlayHost.style.display = 'none';
        }
    }

    function hasInteractiveCollision(x, y, toolbarHeightOverride) {
        if (typeof document.elementsFromPoint !== 'function') return false;
        const h = toolbarHeightOverride || getToolbarHeight();
        const samplePoints = [
            [x + 24, y + 16],
            [x + 24, y + Math.round(h * 0.38)],
            [x + 12, y + Math.round(h * 0.68)],
            [x + 36, y + Math.round(h * 0.68)],
            [x + 24, y + h - 12]
        ];
        const interactiveSelector = 'button, a, label, [role="button"], input, yt-icon-button';
        for (const [px, py] of samplePoints) {
            if (px < 0 || py < 0 || px >= window.innerWidth || py >= window.innerHeight) continue;
            const elements = document.elementsFromPoint(px, py);
            for (const el of elements) {
                if (!el || el === overlayHost || (overlayHost && overlayHost.contains && overlayHost.contains(el))) {
                    continue;
                }
                // Ignore the active <video> and full-player wrappers that contain it
                // (e.g. YouTube's `div#player-container[role="button"]` covers the entire video)
                if (boundVideo && (el === boundVideo || (el.contains && el.contains(boundVideo)))) {
                    continue;
                }
                const interactiveEl =
                    (el.matches && el.matches(interactiveSelector) ? el : null) ||
                    (el.closest && el.closest(interactiveSelector));
                if (interactiveEl && !(boundVideo && interactiveEl.contains && interactiveEl.contains(boundVideo))) {
                    return true;
                }
            }
        }
        return false;
    }

    function findVisibleActionBar() {
        const shortsRoot = document.querySelector('ytd-shorts') || document;
        const bars = shortsRoot.querySelectorAll('reel-action-bar-view-model, #actions');
        for (const bar of bars) {
            if (!isVisibleInViewport(bar)) continue;
            const r = bar.getBoundingClientRect();
            if (r.width >= 36 && r.height >= 100) {
                return r;
            }
        }
        return null;
    }

    function updateOverlayPosition() {
        positionScheduled = false;
        if (doomscrollLockActive) {
            updateLockOverlayLayout();
        }
        if (tornDown || !shortsModeActive || !isOnShortsPage() || isDoomscrollLocked() || !boundVideo || !isVisibleInViewport(boundVideo)) {
            hideOverlay();
            return;
        }

        ensureOverlayMounted();
        if (!overlayHost) return;

        const rect = boundVideo.getBoundingClientRect();
        const normalHeight = getToolbarHeight(false);
        const compactHeight = getToolbarHeight(true);
        const buttonColWidth = 52;
        const outsideGap = 12;
        const minTop = document.fullscreenElement ? 12 : 60;
        const outsideTop = Math.round(Math.max(minTop, rect.top + 8));
        const rightLeft = Math.round(rect.right + outsideGap);
        const leftLeft = Math.round(rect.left - outsideGap - 48);

        const canDockRight = (rightLeft + buttonColWidth) <= window.innerWidth;
        const canDockLeft = leftLeft >= 8;

        let left;
        let top;
        let positioned = false;
        let useCompact = false;

        // 1. Preferred: Align directly above YouTube's visible action bar (zero DOM injection,
        //    seamless visual stack directly above Like; falls back if YouTube renames it).
        const actionBarRect = findVisibleActionBar();
        if (actionBarRect) {
            const barLeft = Math.round(actionBarRect.left);
            const isBarInsideVideo = actionBarRect.left < (rect.right - 4);
            const safeMinTop = isBarInsideVideo ? Math.max(minTop + 48, Math.round(rect.top + 56)) : minTop;

            if (barLeft >= 8 && (barLeft + 48) <= window.innerWidth - 4) {
                const normalBarTop = Math.round(actionBarRect.top - normalHeight);
                const compactBarTop = Math.round(actionBarRect.top - compactHeight);
                if (normalBarTop >= safeMinTop && !hasInteractiveCollision(barLeft, normalBarTop, normalHeight)) {
                    overlayHost.setAttribute('data-dock', isBarInsideVideo ? 'inside' : 'outside');
                    left = barLeft;
                    top = normalBarTop;
                    positioned = true;
                } else if (!isBarInsideVideo && compactBarTop >= safeMinTop && !hasInteractiveCollision(barLeft, compactBarTop, compactHeight)) {
                    overlayHost.setAttribute('data-dock', 'outside');
                    left = barLeft;
                    top = compactBarTop;
                    useCompact = true;
                    positioned = true;
                }
            }
        }

        // 2. Future-proof fallback anchored purely to <video> rect (no YouTube action-bar dependency)
        if (!positioned) {
            if (canDockRight && !hasInteractiveCollision(rightLeft, outsideTop, normalHeight)) {
                overlayHost.setAttribute('data-dock', 'outside');
                left = rightLeft;
                top = outsideTop;
            } else if (canDockLeft && !hasInteractiveCollision(leftLeft, outsideTop, normalHeight)) {
                // Avoid overlapping YouTube's action bar on short/split-screen viewports
                overlayHost.setAttribute('data-dock', 'outside');
                left = leftLeft;
                top = outsideTop;
            } else {
                // Narrow or full-width viewport: dock cleanly inside right edge below player top controls
                overlayHost.setAttribute('data-dock', 'inside');
                left = Math.round(Math.max(8, Math.min(rect.right - 60, window.innerWidth - 60)));
                top = Math.round(Math.max(minTop + 56, rect.top + 72));
            }
        }

        overlayHost.setAttribute('data-compact', useCompact ? 'true' : 'false');
        overlayHost.style.left = `${left}px`;
        overlayHost.style.top = `${top}px`;
        overlayHost.style.display = 'block';
        updateOverlayUI(left, top);
    }

    function scheduleOverlayPosition() {
        if (positionScheduled) return;
        positionScheduled = true;
        requestAnimationFrame(updateOverlayPosition);
    }

    // --- VIDEO DISCOVERY & NAVIGATION ---

    function findVideosDeep(root, results = []) {
        if (!root || typeof root.querySelectorAll !== 'function') return results;
        for (const v of root.querySelectorAll('video')) {
            results.push(v);
        }
        for (const el of root.querySelectorAll('*')) {
            if (el !== overlayHost && el.shadowRoot) {
                findVideosDeep(el.shadowRoot, results);
            }
        }
        return results;
    }

    /**
     * Finds the active Short's HTML5 `<video>` directly by source, visibility,
     * and playback state — with open Shadow-DOM fallback if standard queries miss.
     */
    function findActiveVideo() {
        if (!isOnShortsPage()) return null;

        const shortsRoot = document.querySelector('ytd-shorts');
        let candidates = shortsRoot ? Array.from(shortsRoot.querySelectorAll('video')) : [];
        if (candidates.length === 0) {
            candidates = Array.from(document.querySelectorAll('video'));
        }

        let visibleSourced = candidates.filter(v => (v.currentSrc || v.src) && isVisibleInViewport(v));

        // Open Shadow-DOM fallback (only runs if standard light-DOM queries find no visible video)
        if (visibleSourced.length === 0) {
            const deepCandidates = [...new Set(findVideosDeep(shortsRoot || document))];
            visibleSourced = deepCandidates.filter(v => (v.currentSrc || v.src) && isVisibleInViewport(v));
        }

        if (visibleSourced.length === 0) return null;

        const viewportCenterY = window.innerHeight / 2;
        const distanceToCenter = (v) => {
            const rect = v.getBoundingClientRect();
            return Math.abs((rect.top + rect.height / 2) - viewportCenterY);
        };

        // Prefer a currently playing visible video
        const playing = visibleSourced.filter(v => v.currentTime > 0 && !v.paused && !v.ended);
        const pool = playing.length > 0 ? playing : visibleSourced;

        pool.sort((a, b) => distanceToCenter(a) - distanceToCenter(b));
        return pool[0];
    }

    /**
     * Dynamically locates the nearest vertically scrollable ancestor of `startEl`
     * without relying on hardcoded container IDs like `#shorts-container`.
     */
    function findScrollableAncestor(startEl) {
        let el = startEl ? startEl.parentElement : null;
        while (el && el !== document.documentElement) {
            const overflowY = window.getComputedStyle(el).overflowY;
            const isScrollable = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
            if (isScrollable && el.scrollHeight > el.clientHeight + 50) {
                return el;
            }
            el = el.parentElement;
        }
        return document.scrollingElement || document.documentElement;
    }

    /**
     * Advances to the next Short using a 4-tier cascading strategy:
     *   1. Click YouTube's native Next button if visible.
     *   2. Dispatch ArrowDown keydown if unavailable or Short didn't advance.
     *   3. Scroll the dynamically discovered scrollable ancestor if still unchanged.
     *   4. Dispatch a WheelEvent if YouTube uses a JS wheel virtualizer.
     */
    function scrollToNextShort(video, options = {}) {
        const { force = false } = options;
        const beforeUrl = window.location.href;
        const beforeSrc = (video && (video.currentSrc || video.src)) || '';

        const hasAdvanced = () => {
            if (window.location.href !== beforeUrl) return true;
            const current = boundVideo || video;
            const currentSrc = current ? (current.currentSrc || current.src) : '';
            return Boolean(beforeSrc && currentSrc && currentSrc !== beforeSrc);
        };

        const shouldContinueFallback = () =>
            !tornDown && (force || autoscrollEnabled) && isOnShortsPage() && !isDoomscrollLocked() && !hasAdvanced();

        const nextButton = document.querySelector('#navigation-button-down button');
        const nextButtonVisible = Boolean(nextButton && !nextButton.disabled && isVisibleInViewport(nextButton));

        const hiddenButtonFallback = () => {
            if (!shouldContinueFallback()) return;
            const btn = document.querySelector('#navigation-button-down button');
            if (btn && !btn.disabled) {
                btn.click();
            }
        };

        const wheelFallback = () => {
            if (!shouldContinueFallback() || typeof WheelEvent === 'undefined') {
                if (!nextButtonVisible) hiddenButtonFallback();
                return;
            }
            const target = boundVideo || video || findScrollableAncestor(video) || document.body;
            if (target) {
                target.dispatchEvent(new WheelEvent('wheel', {
                    deltaY: 300,
                    deltaMode: 0,
                    bubbles: true,
                    cancelable: true,
                    composed: true
                }));
            }
            if (!nextButtonVisible) {
                setTimeout(hiddenButtonFallback, 450);
            }
        };

        const scrollAncestorFallback = () => {
            if (!shouldContinueFallback()) return;
            const activeVid = boundVideo || video;
            const scroller = findScrollableAncestor(activeVid);
            if (scroller) {
                const videoHeight = activeVid ? activeVid.getBoundingClientRect().height : 0;
                const step = Math.max(scroller.clientHeight || window.innerHeight, Math.ceil(videoHeight + 40));
                scroller.scrollBy({ top: step, behavior: 'smooth' });
            }
            setTimeout(wheelFallback, 450);
        };

        const dispatchArrowDown = () => {
            const eventInit = {
                key: 'ArrowDown',
                code: 'ArrowDown',
                keyCode: 40,
                which: 40,
                bubbles: true,
                cancelable: true,
                composed: true
            };
            // Dispatch from the active <video> so bubbles+composed reaches player, ytd-shorts, document, and window
            const activeVid = (boundVideo && boundVideo.isConnected) ? boundVideo : (video && video.isConnected ? video : null);
            const target = activeVid || document.querySelector('ytd-shorts') || document;
            target.dispatchEvent(new KeyboardEvent('keydown', eventInit));
        };

        if (nextButtonVisible) {
            nextButton.click();
            setTimeout(() => {
                if (!shouldContinueFallback()) return;
                dispatchArrowDown();
                setTimeout(scrollAncestorFallback, 450);
            }, 450);
            return;
        }

        dispatchArrowDown();
        setTimeout(scrollAncestorFallback, 450);
    }

    // --- PLAYBACK SPEED & EVENT-DRIVEN AUTOSCROLL ---

    function applyPlaybackSpeed(video) {
        if (!video) return;
        // Skip live streams in the Shorts feed (forcing >1x on Infinity duration causes buffering)
        if (video.duration === Infinity) return;
        const targetSpeed = SPEED_OPTIONS[currentSpeedIndex];
        if (Math.abs(video.playbackRate - targetSpeed) > 0.001) {
            video.playbackRate = targetSpeed;
        }
    }

    function stopEndWatchRaf() {
        if (endWatchRafId !== null) {
            cancelAnimationFrame(endWatchRafId);
            endWatchRafId = null;
        }
    }

    function startEndWatchRaf(video) {
        if (endWatchRafId !== null) return;
        const tick = () => {
            endWatchRafId = null;
            if (!shortsModeActive || !autoscrollEnabled || !video || video !== boundVideo || video.paused) {
                return;
            }
            evaluateAutoscroll(video);
        };
        endWatchRafId = requestAnimationFrame(tick);
    }

    function shouldAutoSkipLongShort(video) {
        if (!skipLongEnabled || !video || !video.isConnected) return false;
        if (!Number.isFinite(video.duration)) return false; // Never skip live streams (Infinity)
        return video.duration > Math.max(1, skipLongMaxSeconds);
    }

    function evaluateAutoscroll(video) {
        if (!shortsModeActive || !isOnShortsPage() || !video || !video.isConnected) {
            stopEndWatchRaf();
            return;
        }

        if (isDoomscrollLocked()) {
            enforceDoomscrollLock();
            return;
        }

        const videoSrc = video.currentSrc || video.src;
        if (!videoSrc) return;

        const shortKey = `${window.location.pathname}|${videoSrc}`;
        const now = Date.now();

        // Auto-skip long Shorts BEFORE recording Anti-Doomscroll usage so skipped Shorts
        // don't consume the user's daily Shorts allowance.
        if (shouldAutoSkipLongShort(video) && !video.paused && !isUserTyping() && !isEngagementPanelOpen()) {
            const skipCooldownElapsed = (now - lastScrollTimestamp) > 900;
            if (skipCooldownElapsed && shortKey !== lastScrolledKey) {
                lastScrolledKey = shortKey;
                lastScrollTimestamp = now;
                stopEndWatchRaf();
                scrollToNextShort(video, { force: true });
                return;
            }
            // Still transitioning away from this long Short; don't count it or apply normal scroll logic
            return;
        }

        recordCurrentShortIfNeeded();
        if (isDoomscrollLocked()) return;

        applyPlaybackSpeed(video);

        // Once a genuinely different Short is active after cooldown, allow re-scrolling previous ones.
        // Also self-heal if a previous scroll attempt didn't advance and the same Short looped cleanly.
        if (lastScrolledKey) {
            const movedToDifferentShort = shortKey !== lastScrolledKey && (now - lastScrollTimestamp) > 1200;
            const loopedSameShortAfterMiss =
                shortKey === lastScrolledKey &&
                (now - lastScrollTimestamp) > 3000 &&
                Number.isFinite(video.duration) &&
                video.currentTime > 1.0 &&
                (video.duration - video.currentTime) > 1.5;
            if (movedToDifferentShort || loopedSameShortAfterMiss) {
                lastScrolledKey = null;
            }
        }

        if (autoscrollEnabled && !isUserTyping() && !isEngagementPanelOpen()) {
            const hasDuration = Number.isFinite(video.duration) && video.duration > 0.5;
            const isVideoPlaying = video.currentTime > 0 && !video.paused && !video.ended;

            if (hasDuration && (isVideoPlaying || video.ended)) {
                const remaining = video.duration - video.currentTime;
                const endThreshold = Math.max(0.25, 0.22 * video.playbackRate);
                const isNearEnd = video.ended || remaining < endThreshold;

                // Widen wrap window in background tabs where rAF is paused and timeupdate is throttled
                const wrapWindow = document.hidden
                    ? Math.max(1.5, 1.0 * video.playbackRate)
                    : Math.max(0.75, 0.5 * video.playbackRate);
                const didLoopWrap =
                    shortKey === lastTrackedKey &&
                    video.duration > 2 &&
                    lastTrackedTime >= (video.duration - wrapWindow) &&
                    video.currentTime < 0.5;

                const cooldownElapsed = (now - lastScrollTimestamp) > 1200;

                if ((isNearEnd || didLoopWrap) && cooldownElapsed && shortKey !== lastScrolledKey) {
                    lastScrolledKey = shortKey;
                    lastScrollTimestamp = now;
                    stopEndWatchRaf();
                    // If the user just finished their final allowed Short for today, lock instead of advancing
                    if (doomscrollEnabled && usageLoaded && doomscrollMode === 'shorts' && doomscrollUsage.shortsIds.length >= Math.max(1, doomscrollShortsLimit)) {
                        lockDoomscrollNow();
                        return;
                    }
                    scrollToNextShort(video);
                } else if (isVideoPlaying && remaining <= Math.max(1.2, 1.2 * video.playbackRate) && shortKey !== lastScrolledKey) {
                    // Use frame-accurate rAF only during the final ~1s so 1.5x/2x never misses the end
                    startEndWatchRaf(video);
                } else {
                    stopEndWatchRaf();
                }
            } else {
                stopEndWatchRaf();
            }
        } else {
            stopEndWatchRaf();
        }

        lastTrackedKey = shortKey;
        lastTrackedTime = video.currentTime;
    }

    function unbindVideo() {
        stopEndWatchRaf();
        if (videoListenersController) {
            videoListenersController.abort();
            videoListenersController = null;
        }
        if (videoResizeObserver) {
            videoResizeObserver.disconnect();
            videoResizeObserver = null;
        }
        boundVideo = null;
    }

    function bindVideo(video) {
        if (video === boundVideo) return;

        unbindVideo();
        if (!video) {
            hideOverlay();
            return;
        }

        boundVideo = video;
        videoListenersController = new AbortController();
        const { signal } = videoListenersController;

        const onSpeedSync = () => {
            if (isDoomscrollLocked()) {
                enforceDoomscrollLock();
                return;
            }
            applyPlaybackSpeed(video);
            scheduleOverlayPosition();
            if (skipLongEnabled && Number.isFinite(video.duration)) {
                evaluateAutoscroll(video);
            }
        };

        video.addEventListener('ratechange', onSpeedSync, { signal });
        video.addEventListener('play', onSpeedSync, { signal });
        video.addEventListener('playing', onSpeedSync, { signal });
        video.addEventListener('loadedmetadata', onSpeedSync, { signal });
        video.addEventListener('canplay', onSpeedSync, { signal });
        video.addEventListener('durationchange', onSpeedSync, { signal });
        video.addEventListener('timeupdate', () => evaluateAutoscroll(video), { signal });
        video.addEventListener('ended', () => evaluateAutoscroll(video), { signal });
        video.addEventListener('pause', stopEndWatchRaf, { signal });
        video.addEventListener('emptied', stopEndWatchRaf, { signal });

        if (typeof ResizeObserver !== 'undefined') {
            videoResizeObserver = new ResizeObserver(scheduleOverlayPosition);
            videoResizeObserver.observe(video);
        }

        applyPlaybackSpeed(video);
        scheduleOverlayPosition();
        evaluateAutoscroll(video);
    }

    function syncActiveVideo() {
        syncScheduled = false;
        if (!isExtensionContextValid()) {
            teardownExtension();
            return;
        }
        if (tornDown || !shortsModeActive || !isOnShortsPage()) {
            unbindVideo();
            hideOverlay();
            return;
        }

        if (isDoomscrollLocked()) {
            enforceDoomscrollLock();
            return;
        }

        const activeVideo = findActiveVideo();
        if (activeVideo !== boundVideo) {
            bindVideo(activeVideo);
        } else if (boundVideo) {
            applyPlaybackSpeed(boundVideo);
            scheduleOverlayPosition();
            evaluateAutoscroll(boundVideo);
        } else {
            hideOverlay();
        }
        if (!boundVideo || !shouldAutoSkipLongShort(boundVideo)) {
            recordCurrentShortIfNeeded();
        }
    }

    function scheduleSyncActiveVideo() {
        if (syncScheduled || !shortsModeActive) return;
        syncScheduled = true;
        requestAnimationFrame(syncActiveVideo);
    }

    // --- SHORTS MODE LIFECYCLE (ZERO OVERHEAD ON NON-SHORTS PAGES) ---

    function stopLayoutTransitionTrack() {
        if (transitionTrackRafId !== null) {
            cancelAnimationFrame(transitionTrackRafId);
            transitionTrackRafId = null;
        }
        transitionTrackUntil = 0;
    }

    function trackLayoutTransition(durationMs = 500) {
        if (tornDown || !shortsModeActive) return;
        const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        transitionTrackUntil = Math.max(transitionTrackUntil, now + durationMs);
        if (transitionTrackRafId !== null) return;

        const step = () => {
            if (tornDown || !shortsModeActive) {
                stopLayoutTransitionTrack();
                return;
            }
            updateOverlayPosition();
            const current = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            if (current < transitionTrackUntil) {
                transitionTrackRafId = requestAnimationFrame(step);
            } else {
                transitionTrackRafId = null;
            }
        };
        transitionTrackRafId = requestAnimationFrame(step);
    }

    const onLayoutTransitionRun = (e) => {
        if (!shortsModeActive || !e || !LAYOUT_TRANSITION_PROPS.has(e.propertyName)) return;
        trackLayoutTransition(500);
    };

    const onLayoutTransitionEnd = (e) => {
        if (!shortsModeActive || !e || !LAYOUT_TRANSITION_PROPS.has(e.propertyName)) return;
        scheduleOverlayPosition();
    };

    const onViewportChange = () => {
        scheduleOverlayPosition();
        scheduleSyncActiveVideo();
        // Catch YouTube's own debounced layout transitions (e.g. toggling ExtractActionBar at ~600px)
        clearTimeout(resizeSettleTimer1);
        clearTimeout(resizeSettleTimer2);
        resizeSettleTimer1 = setTimeout(scheduleOverlayPosition, 120);
        resizeSettleTimer2 = setTimeout(scheduleOverlayPosition, 320);
    };

    const onFullscreenChange = () => {
        if (shortsModeActive) {
            ensureOverlayMounted();
            scheduleOverlayPosition();
        }
    };

    const onVisibilityChange = () => {
        if (!shortsModeActive) return;
        if (document.hidden) {
            saveDoomscrollUsage(true);
        } else {
            lastTimerTickMs = Date.now();
            scheduleSyncActiveVideo();
            scheduleOverlayPosition();
        }
    };

    function activateShortsMode() {
        if (shortsModeActive) {
            recordCurrentShortIfNeeded();
            scheduleSyncActiveVideo();
            return;
        }

        shortsModeActive = true;
        lastTimerTickMs = Date.now();
        console.log('AUTOSCROLL: Activated on Shorts (v12).');

        window.addEventListener('resize', onViewportChange, { passive: true });
        window.addEventListener('scroll', onViewportChange, { passive: true, capture: true });
        document.addEventListener('transitionrun', onLayoutTransitionRun, { passive: true, capture: true });
        document.addEventListener('transitionend', onLayoutTransitionEnd, { passive: true, capture: true });
        document.addEventListener('fullscreenchange', onFullscreenChange);
        document.addEventListener('visibilitychange', onVisibilityChange);

        if (typeof ResizeObserver !== 'undefined') {
            const pageManager = document.querySelector('#page-manager, ytd-page-manager');
            if (pageManager) {
                layoutResizeObserver = new ResizeObserver(scheduleOverlayPosition);
                layoutResizeObserver.observe(pageManager);
            }
        }

        if (document.body) {
            shortsDomObserver = new MutationObserver(scheduleSyncActiveVideo);
            shortsDomObserver.observe(document.body, { childList: true, subtree: true });
        }

        themeObserver = new MutationObserver(updateOverlayUI);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });

        // 1s heartbeat while on /shorts: catches silent src swaps + ticks Anti-Doomscroll timer
        heartbeatInterval = setInterval(() => {
            tickDoomscrollTimer();
            syncActiveVideo();
        }, 1000);

        if (isDoomscrollLocked()) {
            enforceDoomscrollLock();
        } else {
            syncActiveVideo();
        }
    }

    function deactivateShortsMode() {
        if (!shortsModeActive) {
            clearDoomscrollLock();
            return;
        }

        saveDoomscrollUsage(true);
        shortsModeActive = false;
        window.removeEventListener('resize', onViewportChange);
        window.removeEventListener('scroll', onViewportChange, { capture: true });
        document.removeEventListener('transitionrun', onLayoutTransitionRun, { capture: true });
        document.removeEventListener('transitionend', onLayoutTransitionEnd, { capture: true });
        document.removeEventListener('fullscreenchange', onFullscreenChange);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        stopLayoutTransitionTrack();

        if (layoutResizeObserver) {
            layoutResizeObserver.disconnect();
            layoutResizeObserver = null;
        }

        if (shortsDomObserver) {
            shortsDomObserver.disconnect();
            shortsDomObserver = null;
        }
        if (themeObserver) {
            themeObserver.disconnect();
            themeObserver = null;
        }
        if (heartbeatInterval) {
            clearInterval(heartbeatInterval);
            heartbeatInterval = null;
        }
        clearTimeout(resizeSettleTimer1);
        clearTimeout(resizeSettleTimer2);
        resizeSettleTimer1 = null;
        resizeSettleTimer2 = null;

        unbindVideo();
        hideOverlay();
        clearDoomscrollLock();
    }

    let lastObservedPathname = window.location.pathname;

    function handleRouteChange() {
        if (tornDown) return;
        if (!isExtensionContextValid()) {
            teardownExtension();
            return;
        }
        lastObservedPathname = window.location.pathname;
        if (isOnShortsPage()) {
            activateShortsMode();
        } else {
            deactivateShortsMode();
        }
    }

    // --- STORAGE SYNC & INITIALIZATION ---

    function applyFeatureState(data) {
        if (data.autoscrollEnabled !== undefined) {
            autoscrollEnabled = Boolean(data.autoscrollEnabled);
        }
        if (data.speedIndex !== undefined && SPEED_OPTIONS[data.speedIndex] !== undefined) {
            currentSpeedIndex = data.speedIndex;
        }
        if (data.skipLongEnabled !== undefined) {
            skipLongEnabled = Boolean(data.skipLongEnabled);
        }
        if (Number.isFinite(Number(data.skipLongMaxSeconds)) && Number(data.skipLongMaxSeconds) > 0) {
            skipLongMaxSeconds = Number(data.skipLongMaxSeconds);
        }
        if (data.doomscrollEnabled !== undefined) {
            doomscrollEnabled = Boolean(data.doomscrollEnabled);
        }
        if (data.doomscrollMode === 'time' || data.doomscrollMode === 'shorts') {
            doomscrollMode = data.doomscrollMode;
        }
        if (Number.isFinite(Number(data.doomscrollShortsLimit)) && Number(data.doomscrollShortsLimit) >= 1) {
            doomscrollShortsLimit = Math.floor(Number(data.doomscrollShortsLimit));
        }
        if (Number.isFinite(Number(data.doomscrollTimeLimit)) && Number(data.doomscrollTimeLimit) > 0) {
            doomscrollTimeLimit = Number(data.doomscrollTimeLimit);
        }

        if (shortsModeActive && isOnShortsPage()) {
            if (isDoomscrollLocked()) {
                enforceDoomscrollLock();
            } else {
                clearDoomscrollLock();
                if (!boundVideo || !shouldAutoSkipLongShort(boundVideo)) {
                    recordCurrentShortIfNeeded();
                }
                scheduleOverlayPosition();
            }
        }
        updateOverlayUI();
        if (boundVideo && !isDoomscrollLocked()) {
            applyPlaybackSpeed(boundVideo);
            if (skipLongEnabled) {
                evaluateAutoscroll(boundVideo);
            }
        }
    }

    function applyDoomscrollUsage(rawUsage) {
        doomscrollUsage = normalizeUsage(rawUsage);
        usageLoaded = true;
        if (shortsModeActive && isOnShortsPage()) {
            if (isDoomscrollLocked()) {
                enforceDoomscrollLock();
            } else {
                clearDoomscrollLock();
                if (!boundVideo || !shouldAutoSkipLongShort(boundVideo)) {
                    recordCurrentShortIfNeeded();
                }
                scheduleOverlayPosition();
            }
        }
        updateOverlayUI();
    }

    function initialize() {
        safeStorageGet(DEFAULT_SETTINGS, (data) => {
            applyFeatureState(data);
        });

        safeLocalGet({ doomscrollUsage: null }, (localData) => {
            applyDoomscrollUsage(localData.doomscrollUsage);
        });

        if (isExtensionContextValid() && chrome.storage && chrome.storage.onChanged) {
            storageChangeHandler = (changes, namespace) => {
                if (tornDown) return;
                if (namespace === 'sync') {
                    const patch = {};
                    for (const key of Object.keys(DEFAULT_SETTINGS)) {
                        if (changes[key]) {
                            patch[key] = changes[key].newValue !== undefined
                                ? changes[key].newValue
                                : DEFAULT_SETTINGS[key];
                        }
                    }
                    if (Object.keys(patch).length > 0) {
                        applyFeatureState(patch);
                    }
                } else if (namespace === 'local' && changes.doomscrollUsage) {
                    applyDoomscrollUsage(changes.doomscrollUsage.newValue);
                }
            };
            chrome.storage.onChanged.addListener(storageChangeHandler);
        }

        globalListenersController = new AbortController();
        const { signal } = globalListenersController;

        window.addEventListener('pagehide', () => saveDoomscrollUsage(true), { signal });

        // Listen for SPA navigations via YouTube events, W3C Navigation API, popstate, and post-click checks
        window.addEventListener('yt-navigate-finish', handleRouteChange, { signal });
        window.addEventListener('yt-page-data-updated', handleRouteChange, { signal });
        window.addEventListener('yt-navigate-start', () => setTimeout(handleRouteChange, 50), { signal });
        window.addEventListener('popstate', handleRouteChange, { signal });

        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('currententrychange', handleRouteChange, { signal });
        }

        document.addEventListener('click', () => {
            if (window.location.pathname !== lastObservedPathname) {
                handleRouteChange();
                return;
            }
            setTimeout(() => {
                if (!tornDown && window.location.pathname !== lastObservedPathname) {
                    handleRouteChange();
                }
            }, 120);
        }, { passive: true, capture: true, signal });

        // Fallback route detector if YouTube ever renames `yt-navigate-finish`
        const titleEl = document.querySelector('head > title');
        if (titleEl) {
            titleObserver = new MutationObserver(() => {
                if (window.location.pathname !== lastObservedPathname) {
                    handleRouteChange();
                }
            });
            titleObserver.observe(titleEl, { childList: true, subtree: true, characterData: true });
        }

        handleRouteChange();
    }

    initialize();
})();
