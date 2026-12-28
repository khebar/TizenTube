// TizenTube Quick & Automatic Subtitle Auto-Translate
// Reuses YouTube's native selectSubtitlesTrackCommand and player captions metadata.

import { configRead, configWrite, configChangeEmitter } from '../config.js';
import { EVENTS } from '../utils/Captions.js';
import { onPlayer } from '../utils/Player.js';
import {
    extractLanguageText,
    resolveLanguageName,
    getComprehensiveLanguageList,
    getCountryLanguage,
    buildLanguageOptions,
    matchLanguageCode,
} from '../utils/subtitleLanguages.js';

const LOG_PREFIX = '[AutoTranslateSubtitles]';
const MAX_CACHED_VIDEOS = 20;
const AUTO_APPLY_RETRY_MS = 500;
const AUTO_APPLY_MAX_ATTEMPTS = 15;

let playerRef = null;
let initialized = false;
let isActivatingInternally = false;
let autoApplyTimer = null;

// Per-video caption metadata harvested from InnerTube JSON responses.
const videoCaptionsCache = new Map();

// Per-video auto-translate lifecycle state to prevent duplicate calls and preserve manual choices.
let videoState = {
    videoId: null,
    autoAttempted: false,
    autoSucceeded: false,
    userOverrode: false,
    retryAttempts: 0,
    lastAppliedLanguage: null,
};

function dispatchYTCommand(cmd) {
    if (typeof window === 'undefined' || !window._yttv) return false;
    for (const key in window._yttv) {
        const entry = window._yttv[key];
        if (entry && entry.instance && typeof entry.instance.resolveCommand === 'function') {
            return entry.instance.resolveCommand(cmd);
        }
    }
    return false;
}

function getCurrentVideoId() {
    try {
        const videoData = playerRef?.getVideoData?.();
        if (videoData && videoData.video_id) {
            return videoData.video_id;
        }
    } catch (_) { }

    try {
        const prVideoId = playerRef?.getPlayerResponse?.()?.videoDetails?.videoId;
        if (prVideoId) return prVideoId;
    } catch (_) { }

    try {
        if (typeof location !== 'undefined' && location.hash && location.hash.includes('watch')) {
            const hashUrl = new URL(location.hash.substring(1), location.href);
            const id = hashUrl.searchParams.get('v');
            if (id) return id;
        }
    } catch (_) { }

    return null;
}

function resetVideoState(videoId) {
    clearTimeout(autoApplyTimer);
    autoApplyTimer = null;
    videoState = {
        videoId: videoId || null,
        autoAttempted: false,
        autoSucceeded: false,
        userOverrode: false,
        retryAttempts: 0,
        lastAppliedLanguage: null,
    };
}

function syncVideoState() {
    const videoId = getCurrentVideoId();
    if (videoId !== videoState.videoId) {
        resetVideoState(videoId);
    }
    return videoId;
}

function setCachedVideoCaptions(videoId, renderer) {
    if (!videoId || !renderer) return;
    if (videoCaptionsCache.size >= MAX_CACHED_VIDEOS && !videoCaptionsCache.has(videoId)) {
        const oldestKey = videoCaptionsCache.keys().next().value;
        if (oldestKey !== undefined) videoCaptionsCache.delete(oldestKey);
    }
    videoCaptionsCache.set(videoId, {
        captionTracks: Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [],
        translationLanguages: Array.isArray(renderer.translationLanguages) ? renderer.translationLanguages : [],
        defaultCaptionTrackIndex: typeof renderer.defaultCaptionTrackIndex === 'number'
            ? renderer.defaultCaptionTrackIndex
            : null,
    });
}

function getCachedLanguagesMap() {
    const stored = configRead('cachedAutoTranslateLanguages');
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
}

/**
 * Merges newly discovered YouTube Auto-translate languages into persistent config storage.
 * Accepts either an array of { languageCode, languageName } objects or a { code: name } map.
 */
export function recordTranslationLanguages(rawLanguages) {
    if (!rawLanguages) return false;

    const current = getCachedLanguagesMap();
    let updated = null;

    const addEntry = (code, rawName) => {
        if (!code || typeof code !== 'string') return;
        const cleanCode = code.trim();
        if (!cleanCode) return;
        const name = extractLanguageText(rawName) || resolveLanguageName(cleanCode);
        if (current[cleanCode] !== name) {
            if (!updated) updated = { ...current };
            updated[cleanCode] = name;
        }
    };

    if (Array.isArray(rawLanguages)) {
        for (const entry of rawLanguages) {
            if (!entry) continue;
            addEntry(entry.languageCode || entry.code, entry.languageName || entry.name);
        }
    } else if (typeof rawLanguages === 'object') {
        for (const [code, name] of Object.entries(rawLanguages)) {
            addEntry(code, name);
        }
    }

    if (updated) {
        configWrite('cachedAutoTranslateLanguages', updated);
        return true;
    }
    return false;
}

/**
 * Returns a map of all supported translation languages ({ code: name }).
 * Uses YouTube's discovered/cached Auto-translate list as the authoritative source,
 * falling back to the bundled list only before YouTube metadata has been observed.
 */
export function getAvailableTranslationLanguagesMap() {
    const fallback = getComprehensiveLanguageList();
    const cached = getCachedLanguagesMap();
    return { ...fallback, ...cached };
}

/**
 * Returns sorted [{ code, name, label }] options for the language selector UI.
 */
export function getAvailableTranslationLanguageOptions() {
    return buildLanguageOptions(getAvailableTranslationLanguagesMap());
}

/**
 * Determines the default BCP-47 language code when the user has not explicitly selected one.
 */
export function getDefaultTranslationLanguageCode() {
    const availableMap = getAvailableTranslationLanguagesMap();
    const candidates = [];

    try {
        if (typeof window !== 'undefined' && window.yt?.config_?.HL) {
            candidates.push(window.yt.config_.HL);
        }
    } catch (_) { }

    try {
        if (typeof window !== 'undefined' && window.yt?.config_?.GL) {
            const countryLang = getCountryLanguage(window.yt.config_.GL);
            if (countryLang?.code) candidates.push(countryLang.code);
        }
    } catch (_) { }

    try {
        if (typeof navigator !== 'undefined' && navigator.language) {
            candidates.push(navigator.language);
        }
    } catch (_) { }

    for (const candidate of candidates) {
        const matched = matchLanguageCode(candidate, availableMap);
        if (matched) return matched;
    }

    const options = buildLanguageOptions(availableMap);
    return options.length > 0 ? options[0].code : 'en';
}

/**
 * Returns the effective preferred translation language as { code, name, label }.
 */
export function getPreferredTranslationLanguage() {
    const availableMap = getAvailableTranslationLanguagesMap();
    const configured = configRead('preferredAutoTranslateLanguage');
    const code = configured || getDefaultTranslationLanguageCode();
    const name = resolveLanguageName(code, availableMap[code]);
    return { code, name };
}

/**
 * Reads caption metadata for the current video from cache, player response, or tracklist option.
 */
export function getCurrentVideoCaptionMetadata() {
    const videoId = syncVideoState();

    // 1. Check live player response when it matches the current video.
    try {
        const pr = playerRef?.getPlayerResponse?.();
        const prVideoId = pr?.videoDetails?.videoId || null;
        const renderer = pr?.captions?.playerCaptionsTracklistRenderer;
        if (renderer && (!videoId || !prVideoId || prVideoId === videoId)) {
            if (Array.isArray(renderer.translationLanguages) && renderer.translationLanguages.length > 0) {
                recordTranslationLanguages(renderer.translationLanguages);
            }
            if (prVideoId) {
                setCachedVideoCaptions(prVideoId, renderer);
            }
            return {
                videoId: prVideoId || videoId,
                loaded: true,
                captionTracks: Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [],
                translationLanguages: Array.isArray(renderer.translationLanguages) ? renderer.translationLanguages : [],
                defaultCaptionTrackIndex: typeof renderer.defaultCaptionTrackIndex === 'number'
                    ? renderer.defaultCaptionTrackIndex
                    : null,
            };
        }
    } catch (_) { }

    // 2. Check cached InnerTube response captured via JSON.parse interception.
    if (videoId && videoCaptionsCache.has(videoId)) {
        const cached = videoCaptionsCache.get(videoId);
        return {
            videoId,
            loaded: true,
            captionTracks: cached.captionTracks,
            translationLanguages: cached.translationLanguages,
            defaultCaptionTrackIndex: cached.defaultCaptionTrackIndex,
        };
    }

    // 3. Fallback to player captions module options.
    try {
        const tracklist = playerRef?.getOption?.('captions', 'tracklist');
        if (Array.isArray(tracklist)) {
            const translationLanguages = playerRef?.getOption?.('captions', 'translationLanguages');
            if (Array.isArray(translationLanguages) && translationLanguages.length > 0) {
                recordTranslationLanguages(translationLanguages);
            }
            return {
                videoId,
                loaded: tracklist.length > 0,
                captionTracks: tracklist,
                translationLanguages: Array.isArray(translationLanguages) ? translationLanguages : [],
                defaultCaptionTrackIndex: null,
            };
        }
    } catch (_) { }

    return {
        videoId,
        loaded: false,
        captionTracks: [],
        translationLanguages: [],
        defaultCaptionTrackIndex: null,
    };
}

/**
 * Returns usable source subtitle tracks (manual or auto-generated) that support Auto-translate.
 */
export function getUsableSourceTracks(metadata) {
    const meta = metadata || getCurrentVideoCaptionMetadata();
    if (!Array.isArray(meta.captionTracks)) return [];
    return meta.captionTracks.filter((track) => {
        if (!track || typeof track !== 'object') return false;
        if (!track.languageCode) return false;
        // Treat omitted isTranslatable as usable; explicitly skip non-translatable tracks.
        return track.isTranslatable !== false;
    });
}

/**
 * Returns true if the current video has at least one subtitle track usable for Auto-translate.
 */
export function canAutoTranslate() {
    return getUsableSourceTracks().length > 0;
}

function pickSourceTrack(usableTracks, defaultCaptionTrackIndex, allTracks) {
    if (!usableTracks.length) return null;

    // 1. Prefer currently active track if it is usable.
    try {
        const active = playerRef?.getOption?.('captions', 'track');
        if (active && active.languageCode) {
            const match = usableTracks.find((t) =>
                t.languageCode === active.languageCode && (t.kind || '') === (active.kind || '')
            ) || usableTracks.find((t) => t.languageCode === active.languageCode);
            if (match) return match;
        }
    } catch (_) { }

    // 2. Prefer YouTube's default caption track if usable.
    if (typeof defaultCaptionTrackIndex === 'number' && Array.isArray(allTracks)) {
        const defaultTrack = allTracks[defaultCaptionTrackIndex];
        if (defaultTrack && usableTracks.includes(defaultTrack)) {
            return defaultTrack;
        }
    }
    const flaggedDefault = usableTracks.find((t) => t.isDefault);
    if (flaggedDefault) return flaggedDefault;

    // 3. Prefer manually uploaded track over ASR.
    const manualTrack = usableTracks.find((t) => t.kind !== 'asr');
    if (manualTrack) return manualTrack;

    // 4. Fallback to first usable track (including auto-generated ASR).
    return usableTracks[0];
}

function getUsableSourceTrackIndices(meta, preferredTrack) {
    if (!Array.isArray(meta.captionTracks)) return [];
    const indices = [];
    if (preferredTrack) {
        const preferredIdx = meta.captionTracks.indexOf(preferredTrack);
        if (preferredIdx >= 0) indices.push(preferredIdx);
    }
    for (let i = 0; i < meta.captionTracks.length; i++) {
        const track = meta.captionTracks[i];
        if (!track || typeof track !== 'object' || !track.languageCode) continue;
        if (track.isTranslatable === false) continue;
        if (!indices.includes(i)) indices.push(i);
    }
    return indices;
}

function ensureCaptionsEnabled(sourceTrack) {
    if (!playerRef || !sourceTrack) return;
    try {
        if (typeof playerRef.loadModule === 'function') {
            playerRef.loadModule('captions');
        }
    } catch (_) { }

    try {
        const currentTrack = playerRef.getOption?.('captions', 'track');
        if ((!currentTrack || !currentTrack.languageCode) && typeof playerRef.setOption === 'function') {
            const trackToSelect = { languageCode: sourceTrack.languageCode };
            if (sourceTrack.kind) trackToSelect.kind = sourceTrack.kind;
            playerRef.setOption('captions', 'track', trackToSelect);
        }
    } catch (_) { }
}

/**
 * Activates YouTube's native Auto-translate for the preferred language.
 * Returns { ok: boolean, reason?: string, language: { code, name } }.
 */
export function activateAutoTranslate({ closePopup = false, isManual = false } = {}) {
    const language = getPreferredTranslationLanguage();
    const meta = getCurrentVideoCaptionMetadata();
    const usableTracks = getUsableSourceTracks(meta);

    if (!language.code) {
        console.warn(`${LOG_PREFIX} No preferred translation language configured.`);
        return { ok: false, reason: 'no_language', language };
    }

    if (usableTracks.length === 0) {
        console.info(`${LOG_PREFIX} No usable source subtitle tracks available for translation.`);
        return { ok: false, reason: 'no_subtitles', language };
    }

    // Resolve authoritative name from the video's list if present.
    // Do NOT block languages omitted from meta.translationLanguages: YouTube's timedtext
    // backend supports languages injected by moreSubtitles.js (e.g. from Other Languages).
    let targetName = language.name;
    if (Array.isArray(meta.translationLanguages)) {
        const exact = meta.translationLanguages.find(
            (lang) => lang && lang.languageCode && lang.languageCode.toLowerCase() === language.code.toLowerCase()
        );
        if (exact) {
            targetName = extractLanguageText(exact.languageName) || targetName;
        }
    }

    const sourceTrack = pickSourceTrack(usableTracks, meta.defaultCaptionTrackIndex, meta.captionTracks);
    const sourceTrackIndices = getUsableSourceTrackIndices(meta, sourceTrack);

    isActivatingInternally = true;
    try {
        ensureCaptionsEnabled(sourceTrack);

        const translationLanguage = {
            languageCode: language.code,
            languageName: targetName,
        };
        if (sourceTrackIndices.length > 0) {
            translationLanguage.translationSourceTrackIndices = sourceTrackIndices;
        }

        const selectCmd = {
            selectSubtitlesTrackCommand: {
                translationLanguage,
            },
        };

        dispatchYTCommand(selectCmd);

        if (closePopup) {
            dispatchYTCommand({
                signalAction: {
                    signal: 'POPUP_BACK',
                },
            });
        }

        if (!isManual) {
            videoState.autoSucceeded = true;
            videoState.lastAppliedLanguage = language.code;
        } else {
            // Manual quick action counts as the user's explicit choice for this video.
            videoState.lastAppliedLanguage = language.code;
        }

        console.info(`${LOG_PREFIX} Activated auto-translate to ${targetName} (${language.code}).`);
        return { ok: true, language: { code: language.code, name: targetName } };
    } catch (e) {
        console.warn(`${LOG_PREFIX} Failed to activate auto-translate:`, e);
        return { ok: false, reason: 'error', language };
    } finally {
        isActivatingInternally = false;
    }
}

/**
 * Called by resolveCommand.js when a subtitle command passes through so manual user
 * choices are respected and automatic translation does not re-trigger for the same video.
 */
export function notifyExternalSubtitleCommand(cmd) {
    if (isActivatingInternally) return;
    if (cmd && cmd.selectSubtitlesTrackCommand) {
        syncVideoState();
        videoState.userOverrode = true;
    }
}

function isShortsPage() {
    try {
        const stats = playerRef?.getVideoStats?.();
        if (stats && Object.values(stats).some((v) => v === 'shortspage')) {
            return true;
        }
    } catch (_) { }
    return false;
}

function scheduleAutoTranslateRetry() {
    if (videoState.retryAttempts >= AUTO_APPLY_MAX_ATTEMPTS) return;
    clearTimeout(autoApplyTimer);
    videoState.retryAttempts++;
    autoApplyTimer = setTimeout(() => tryAutoTranslate(), AUTO_APPLY_RETRY_MS);
}

function tryAutoTranslate() {
    clearTimeout(autoApplyTimer);
    autoApplyTimer = null;

    if (!configRead('enableAutoTranslateSubtitles')) return;
    if (!playerRef) return;

    const videoId = syncVideoState();
    if (!videoId) return;
    if (isShortsPage()) return;
    if (videoState.autoAttempted || videoState.autoSucceeded || videoState.userOverrode) return;

    const meta = getCurrentVideoCaptionMetadata();
    if (!meta.loaded) {
        scheduleAutoTranslateRetry();
        return;
    }

    const usableTracks = getUsableSourceTracks(meta);
    if (usableTracks.length === 0) {
        // Video metadata loaded with no translatable subtitle tracks; do not interrupt playback.
        videoState.autoAttempted = true;
        return;
    }

    videoState.autoAttempted = true;
    activateAutoTranslate({ closePopup: false, isManual: false });
}

function checkForManualTrackOverride() {
    if (isActivatingInternally) return;
    if (!videoState.autoSucceeded || videoState.userOverrode) return;
    if (!playerRef || typeof playerRef.getOption !== 'function') return;

    try {
        const currentTrack = playerRef.getOption('captions', 'track');
        const activeTranslation = currentTrack?.translationLanguage?.languageCode || currentTrack?.translationLanguage;
        if (!currentTrack || !currentTrack.languageCode) {
            videoState.userOverrode = true;
        } else if (
            videoState.lastAppliedLanguage &&
            activeTranslation &&
            String(activeTranslation).toLowerCase() !== videoState.lastAppliedLanguage.toLowerCase()
        ) {
            videoState.userOverrode = true;
        }
    } catch (_) { }
}

function patchJsonParseForCaptions() {
    if (typeof JSON === 'undefined' || JSON.parse.isPatchedByAutoTranslate) return;

    const origParse = JSON.parse;
    const patchedParse = function () {
        const result = origParse.apply(this, arguments);
        try {
            if (result && typeof result === 'object') {
                const renderer = result?.captions?.playerCaptionsTracklistRenderer;
                if (renderer) {
                    if (Array.isArray(renderer.translationLanguages) && renderer.translationLanguages.length > 0) {
                        recordTranslationLanguages(renderer.translationLanguages);
                    }
                    const parsedVideoId = result?.videoDetails?.videoId;
                    if (parsedVideoId) {
                        setCachedVideoCaptions(parsedVideoId, renderer);
                    }
                }
            }
        } catch (_) { }
        return result;
    };
    patchedParse.isPatchedByAutoTranslate = true;
    JSON.parse = patchedParse;
}

function handleStateChange() {
    syncVideoState();
    const state = playerRef?.getPlayerStateObject?.();
    if (state?.isPlaying) {
        tryAutoTranslate();
    }
}

function handleTrackListChanged() {
    const previousId = videoState.videoId;
    const currentId = syncVideoState();
    // If tracks arrived after initial load on the same video and user has not overridden, re-evaluate once.
    if (currentId && currentId === previousId && !videoState.autoSucceeded && !videoState.userOverrode) {
        const meta = getCurrentVideoCaptionMetadata();
        if (getUsableSourceTracks(meta).length > 0) {
            videoState.autoAttempted = false;
        }
    }
    tryAutoTranslate();
}

function handleHashChange() {
    syncVideoState();
}

function handleConfigChange(ev) {
    const key = ev?.detail?.key;
    if (key === 'enableAutoTranslateSubtitles' && ev?.detail?.value) {
        syncVideoState();
        if (!videoState.autoSucceeded && !videoState.userOverrode) {
            videoState.autoAttempted = false;
            videoState.retryAttempts = 0;
            tryAutoTranslate();
        }
    }
}

/**
 * Allows injecting a player reference in tests without DOM polling.
 */
export function setPlayerForTesting(mockPlayer) {
    playerRef = mockPlayer;
}

/**
 * Resets internal module state (used by automated tests).
 */
export function resetStateForTesting() {
    videoCaptionsCache.clear();
    resetVideoState(null);
    isActivatingInternally = false;
}

export function initAutoTranslateSubtitles() {
    if (initialized || typeof window === 'undefined' || typeof document === 'undefined') return;
    initialized = true;

    patchJsonParseForCaptions();

    window.addEventListener('hashchange', handleHashChange, false);
    configChangeEmitter.addEventListener(EVENTS.CONFIG_CHANGE, handleConfigChange);

    onPlayer((player) => {
        playerRef = player;
        player.addEventListener(EVENTS.YT_STATE_CHANGE, handleStateChange);
        player.addEventListener(EVENTS.YT_CAPTIONS_TRACKLIST_CHANGED, handleTrackListChanged);
        player.addEventListener(EVENTS.YT_CAPTIONS_SETTINGS_CHANGED, checkForManualTrackOverride);
        handleStateChange();
    });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    initAutoTranslateSubtitles();
}
