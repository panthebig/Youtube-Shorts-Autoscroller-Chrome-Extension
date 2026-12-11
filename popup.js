/**
 * popup.js
 * Manages Autoscroll, Playback Speed, and Anti-Doomscroll settings + daily progress.
 */

const PRESETS = {
    shorts: [5, 10, 20, 30],
    time: [5, 15, 30, 60]
};

const LIMIT_DEFAULTS = {
    shorts: 20,
    time: 15,
    skipLong: 120
};

function getTodayKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function formatDuration(totalSeconds) {
    const sec = Math.max(0, Math.floor(totalSeconds));
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${mins}:${String(rem).padStart(2, '0')}`;
}

function parseCustomLimit(mode, rawValue) {
    const fallback = LIMIT_DEFAULTS[mode] || 20;
    const str = String(rawValue ?? '').trim();
    if (!str) return null;
    const parsed = mode === 'shorts' ? parseInt(str, 10) : parseFloat(str);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return mode === 'shorts' ? Math.max(1, Math.floor(parsed)) : Math.round(parsed * 100) / 100;
}

function normalizeLimitOrFallback(mode, rawValue) {
    return parseCustomLimit(mode, rawValue) ?? (LIMIT_DEFAULTS[mode] || 20);
}

document.addEventListener('DOMContentLoaded', () => {
    const autoscrollToggle = document.getElementById('autoscrollToggle');
    const speedSelect = document.getElementById('speedSelect');
    const skipLongToggle = document.getElementById('skipLongToggle');
    const skipLongRow = document.getElementById('skipLongRow');
    const skipLongMaxInput = document.getElementById('skipLongMaxInput');

    const doomscrollToggle = document.getElementById('doomscrollToggle');
    const doomscrollPanel = document.getElementById('doomscrollPanel');
    const doomscrollMode = document.getElementById('doomscrollMode');
    const limitInput = document.getElementById('doomscrollLimitInput');
    const limitUnit = document.getElementById('doomscrollLimitUnit');
    const presetRow = document.getElementById('presetRow');

    const usageText = document.getElementById('usageText');
    const statusBadge = document.getElementById('statusBadge');
    const progressFill = document.getElementById('progressFill');
    const resetUsageBtn = document.getElementById('resetUsageBtn');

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

    let settings = { ...DEFAULT_SETTINGS };

    let usage = {
        date: getTodayKey(),
        shortsIds: [],
        secondsWatched: 0,
        locked: false
    };

    let lastRenderedPresetMode = null;
    let limitDebounceTimer = null;
    let skipLongDebounceTimer = null;

    function normalizeUsage(raw) {
        const today = getTodayKey();
        if (!raw || raw.date !== today) {
            return { date: today, shortsIds: [], secondsWatched: 0, locked: false };
        }
        return {
            date: today,
            shortsIds: Array.isArray(raw.shortsIds) ? raw.shortsIds : [],
            secondsWatched: Number.isFinite(raw.secondsWatched) ? raw.secondsWatched : 0,
            locked: Boolean(raw.locked)
        };
    }

    function applyNewLimit(mode, value, syncInputField = false) {
        const normalized = normalizeLimitOrFallback(mode, value);
        const cur = normalizeUsage(usage);

        if (mode === 'time') {
            settings.doomscrollTimeLimit = normalized;
            if (cur.locked && cur.secondsWatched < normalized * 60) {
                cur.locked = false;
                chrome.storage.local.set({ doomscrollUsage: cur });
                usage = cur;
            }
            chrome.storage.sync.set({ doomscrollTimeLimit: normalized });
        } else {
            settings.doomscrollShortsLimit = normalized;
            if (cur.locked && cur.shortsIds.length < normalized) {
                cur.locked = false;
                chrome.storage.local.set({ doomscrollUsage: cur });
                usage = cur;
            }
            chrome.storage.sync.set({ doomscrollShortsLimit: normalized });
        }

        if (syncInputField) {
            limitInput.value = String(normalized);
        }
        renderUI(syncInputField);
    }

    function renderPresets(mode, currentLimit) {
        if (lastRenderedPresetMode !== mode) {
            lastRenderedPresetMode = mode;
            presetRow.textContent = '';
            const values = PRESETS[mode] || PRESETS.shorts;
            for (const val of values) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'preset-btn';
                btn.dataset.value = String(val);
                btn.textContent = mode === 'time' ? `${val}m` : String(val);
                btn.addEventListener('click', () => {
                    applyNewLimit(mode, val, true);
                });
                presetRow.appendChild(btn);
            }
        }

        for (const btn of presetRow.querySelectorAll('.preset-btn')) {
            btn.classList.toggle('active', Number(btn.dataset.value) === currentLimit);
        }
    }

    function renderUI(forceSyncInput = true) {
        autoscrollToggle.checked = Boolean(settings.autoscrollEnabled);
        speedSelect.value = String(settings.speedIndex);

        const skipLongOn = Boolean(settings.skipLongEnabled);
        skipLongToggle.checked = skipLongOn;
        skipLongRow.classList.toggle('hidden', !skipLongOn);
        if (forceSyncInput || document.activeElement !== skipLongMaxInput) {
            skipLongMaxInput.value = String(settings.skipLongMaxSeconds);
        }

        const enabled = Boolean(settings.doomscrollEnabled);
        doomscrollToggle.checked = enabled;
        doomscrollPanel.classList.toggle('hidden', !enabled);

        const mode = settings.doomscrollMode === 'time' ? 'time' : 'shorts';
        const currentLimit = mode === 'time' ? settings.doomscrollTimeLimit : settings.doomscrollShortsLimit;

        doomscrollMode.value = mode;
        limitInput.min = mode === 'time' ? '0.1' : '1';
        limitInput.removeAttribute('max');
        limitInput.step = mode === 'time' ? 'any' : '1';
        limitInput.inputMode = mode === 'time' ? 'decimal' : 'numeric';
        limitUnit.textContent = mode === 'time' ? 'min' : 'Shorts';

        // Never overwrite the input while the user is actively typing
        if (document.activeElement !== limitInput) {
            limitInput.value = String(currentLimit);
        }

        renderPresets(mode, currentLimit);

        // Render today's progress bar & lock state (matches content.js truth directly)
        const todayUsage = normalizeUsage(usage);
        let ratio = 0;
        let locked = false;

        if (mode === 'time') {
            const limitSec = Math.max(1, Number(settings.doomscrollTimeLimit) * 60);
            const watchedSec = todayUsage.secondsWatched;
            ratio = Math.min(1, watchedSec / limitSec);
            locked = watchedSec >= limitSec;
            usageText.textContent = `${formatDuration(watchedSec)} / ${formatDuration(limitSec)}`;
        } else {
            const limitCount = Math.max(1, Number(settings.doomscrollShortsLimit));
            const watchedCount = todayUsage.shortsIds.length;
            ratio = Math.min(1, watchedCount / limitCount);
            if (watchedCount > limitCount) locked = true;
            else if (watchedCount < limitCount) locked = false;
            else locked = Boolean(todayUsage.locked);
            usageText.textContent = `${watchedCount} / ${limitCount} Shorts`;
        }

        progressFill.style.width = `${Math.round(ratio * 100)}%`;
        progressFill.classList.toggle('locked', locked);
        progressFill.classList.toggle('warn', !locked && ratio >= 0.8);

        statusBadge.textContent = locked ? 'Locked' : 'Active';
        statusBadge.classList.toggle('locked', locked);
    }

    function loadAll() {
        chrome.storage.sync.get(settings, (syncData) => {
            settings = { ...settings, ...syncData };
            chrome.storage.local.get({ doomscrollUsage: null }, (localData) => {
                usage = normalizeUsage(localData.doomscrollUsage);
                renderUI(true);
            });
        });
    }

    autoscrollToggle.addEventListener('change', () => {
        settings.autoscrollEnabled = autoscrollToggle.checked;
        chrome.storage.sync.set({ autoscrollEnabled: settings.autoscrollEnabled });
    });

    speedSelect.addEventListener('change', () => {
        settings.speedIndex = parseInt(speedSelect.value, 10);
        chrome.storage.sync.set({ speedIndex: settings.speedIndex });
    });

    skipLongToggle.addEventListener('change', () => {
        settings.skipLongEnabled = skipLongToggle.checked;
        chrome.storage.sync.set({ skipLongEnabled: settings.skipLongEnabled });
        renderUI(true);
    });

    skipLongMaxInput.addEventListener('input', () => {
        clearTimeout(skipLongDebounceTimer);
        const parsed = parseCustomLimit('skipLong', skipLongMaxInput.value);
        if (parsed !== null) {
            skipLongDebounceTimer = setTimeout(() => {
                settings.skipLongMaxSeconds = parsed;
                chrome.storage.sync.set({ skipLongMaxSeconds: parsed });
            }, 350);
        }
    });

    const commitSkipLongInput = () => {
        clearTimeout(skipLongDebounceTimer);
        const normalized = normalizeLimitOrFallback('skipLong', skipLongMaxInput.value);
        settings.skipLongMaxSeconds = normalized;
        skipLongMaxInput.value = String(normalized);
        chrome.storage.sync.set({ skipLongMaxSeconds: normalized });
    };
    skipLongMaxInput.addEventListener('change', commitSkipLongInput);
    skipLongMaxInput.addEventListener('blur', commitSkipLongInput);
    skipLongMaxInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            commitSkipLongInput();
            skipLongMaxInput.blur();
        }
    });

    doomscrollToggle.addEventListener('change', () => {
        settings.doomscrollEnabled = doomscrollToggle.checked;
        chrome.storage.sync.set({ doomscrollEnabled: settings.doomscrollEnabled });
        renderUI(true);
    });

    doomscrollMode.addEventListener('change', () => {
        settings.doomscrollMode = doomscrollMode.value;
        const nextUsage = { ...normalizeUsage(usage), locked: false };
        chrome.storage.sync.set({ doomscrollMode: settings.doomscrollMode });
        chrome.storage.local.set({ doomscrollUsage: nextUsage });
        usage = nextUsage;
        renderUI(true);
    });

    // Debounce typing so multi-digit numbers (e.g. typing "2" on the way to "25")
    // never prematurely trigger a lock mid-keystroke; Enter/blur/change commits immediately.
    limitInput.addEventListener('input', () => {
        clearTimeout(limitDebounceTimer);
        const mode = settings.doomscrollMode === 'time' ? 'time' : 'shorts';
        const parsed = parseCustomLimit(mode, limitInput.value);
        if (parsed !== null) {
            limitDebounceTimer = setTimeout(() => {
                applyNewLimit(mode, parsed, false);
            }, 400);
        }
    });

    const commitInput = () => {
        clearTimeout(limitDebounceTimer);
        const mode = settings.doomscrollMode === 'time' ? 'time' : 'shorts';
        applyNewLimit(mode, limitInput.value, true);
    };
    limitInput.addEventListener('change', commitInput);
    limitInput.addEventListener('blur', commitInput);
    limitInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            commitInput();
            limitInput.blur();
        }
    });

    resetUsageBtn.addEventListener('click', () => {
        const fresh = { date: getTodayKey(), shortsIds: [], secondsWatched: 0, locked: false };
        usage = fresh;
        chrome.storage.local.set({ doomscrollUsage: fresh });
        renderUI(false);
    });

    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace === 'sync') {
            for (const key of Object.keys(DEFAULT_SETTINGS)) {
                if (changes[key]) {
                    settings[key] = changes[key].newValue !== undefined
                        ? changes[key].newValue
                        : DEFAULT_SETTINGS[key];
                }
            }
            renderUI(false);
        } else if (namespace === 'local' && changes.doomscrollUsage) {
            usage = normalizeUsage(changes.doomscrollUsage.newValue);
            renderUI(false);
        }
    });

    loadAll();
});
