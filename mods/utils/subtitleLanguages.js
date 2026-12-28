// Shared pure helpers for subtitle language metadata and formatting.

import languages from '../translations/language-names.js';

// Covers YouTube's standard & "Other languages" Auto-translate targets (including legacy aliases)
// so all supported languages remain selectable even before a video with captions is loaded.
export const FALLBACK_LANGUAGE_CODES = [
    'af', 'ak', 'sq', 'am', 'ar', 'hy', 'as', 'ay', 'az', 'bm', 'eu', 'be',
    'bn', 'bho', 'bs', 'bg', 'my', 'ca', 'ceb', 'ny', 'zh-Hans', 'zh-Hant',
    'zh-CN', 'zh-TW', 'zh-HK', 'co', 'hr', 'cs', 'da', 'dv', 'doi', 'nl',
    'en', 'eo', 'et', 'ee', 'fil', 'fi', 'fr', 'fy', 'gl', 'lg', 'ka', 'de',
    'el', 'gn', 'gu', 'ht', 'ha', 'haw', 'he', 'iw', 'hi', 'hmn', 'hu', 'is',
    'ig', 'ilo', 'id', 'ga', 'it', 'ja', 'jv', 'kl', 'kn', 'kk', 'km', 'rw',
    'ko', 'kri', 'ku', 'ckb', 'ky', 'lo', 'la', 'lv', 'ln', 'lt', 'lb', 'mk',
    'mai', 'mg', 'ms', 'ml', 'mt', 'mni-Mtei', 'mi', 'mr', 'lus', 'mn', 'ne',
    'nso', 'no', 'or', 'om', 'ps', 'fa', 'pl', 'pt', 'pa', 'qu', 'ro', 'ru',
    'sm', 'sa', 'gd', 'sr', 'st', 'sn', 'sd', 'si', 'sk', 'sl', 'so', 'es',
    'su', 'sw', 'sv', 'tl', 'tg', 'ta', 'tt', 'te', 'th', 'ti', 'ts', 'tr',
    'tk', 'uk', 'ur', 'ug', 'uz', 'vi', 'cy', 'xh', 'yi', 'yo', 'zu'
];

const EXTRA_LANGUAGE_NAMES = {
    iw: 'Hebrew',
    'mni-Mtei': 'Meiteilon (Manipuri)',
};

/**
 * Extracts plain text from YouTube InnerTube text objects (simpleText, content, runs, or string).
 */
export function extractLanguageText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value.simpleText === 'string') return value.simpleText.trim();
    if (typeof value.content === 'string') return value.content.trim();
    if (Array.isArray(value.runs)) {
        return value.runs.map((run) => (run && run.text ? run.text : '')).join('').trim();
    }
    return '';
}

/**
 * Resolves a human-readable display name for a BCP-47 language code using language-names.js.
 */
export function resolveLanguageName(code, fallbackName) {
    if (fallbackName && typeof fallbackName === 'string' && fallbackName.trim()) {
        return fallbackName.trim();
    }
    if (!code) return '';
    if (EXTRA_LANGUAGE_NAMES[code]) {
        return EXTRA_LANGUAGE_NAMES[code];
    }
    try {
        const longNames = languages.language.standard.long;
        if (longNames[code]) return longNames[code];
        if (code.includes('-')) {
            const [lang, region] = code.split('-');
            if (!longNames[lang]) return code;
            const languageName = longNames[lang];
            const regionName = languages.region.long[region] || region;
            return `${languageName} (${regionName})`;
        }
        return code;
    } catch (_) {
        return code;
    }
}

/**
 * Returns an object mapping language code -> localized language name for fallback codes.
 */
export function getComprehensiveLanguageList() {
    const map = {};
    FALLBACK_LANGUAGE_CODES.forEach((code) => {
        map[code] = resolveLanguageName(code);
    });
    return map;
}

/**
 * Infers the most likely language for a given ISO 3166-1 alpha-2 country code using Intl.Locale.
 * Returns { code, name } or null if unknown.
 */
export function getCountryLanguage(countryCode) {
    if (!countryCode) return null;
    try {
        const region = String(countryCode).toUpperCase();

        const zhRegionMap = { CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK', SG: 'zh-CN' };
        if (zhRegionMap[region]) {
            const code = zhRegionMap[region];
            return { code, name: resolveLanguageName(code) };
        }

        const base = new Intl.Locale('und', { region });
        const maximized = base.maximize ? base.maximize() : base;
        const lang = maximized.language || 'en';

        return { code: lang, name: resolveLanguageName(lang) };
    } catch (e) {
        console.warn('TizenTube Subtitle Localization: Could not infer language for country', countryCode, e);
        return null;
    }
}

/**
 * Normalizes a list or map of translation languages into sorted [{ code, name, label }] entries.
 * Disambiguates duplicate display names by appending "(code)" to label while keeping code stable.
 */
export function buildLanguageOptions(languageMap) {
    const entries = Object.entries(languageMap || {})
        .filter(([code]) => typeof code === 'string' && code.trim().length > 0)
        .map(([code, rawName]) => {
            const cleanCode = code.trim();
            const name = resolveLanguageName(cleanCode, rawName);
            return { code: cleanCode, name };
        });

    const nameCounts = {};
    for (const entry of entries) {
        const key = entry.name.toLowerCase();
        nameCounts[key] = (nameCounts[key] || 0) + 1;
    }

    return entries
        .map((entry) => ({
            code: entry.code,
            name: entry.name,
            label: nameCounts[entry.name.toLowerCase()] > 1
                ? `${entry.name} (${entry.code})`
                : entry.name,
        }))
        .sort((a, b) => {
            const byLabel = a.label.localeCompare(b.label);
            return byLabel !== 0 ? byLabel : a.code.localeCompare(b.code);
        });
}

/**
 * Normalizes a preferred language code by matching exact or base subtag against available codes.
 */
export function matchLanguageCode(candidate, availableMap) {
    if (!candidate || !availableMap) return null;
    const trimmed = String(candidate).trim();
    if (!trimmed) return null;

    if (Object.prototype.hasOwnProperty.call(availableMap, trimmed)) {
        return trimmed;
    }

    const lower = trimmed.toLowerCase();
    const keys = Object.keys(availableMap);
    const caseMatch = keys.find((k) => k.toLowerCase() === lower);
    if (caseMatch) return caseMatch;

    const base = lower.split('-')[0];
    const baseMatch = keys.find((k) => k.toLowerCase() === base);
    return baseMatch || null;
}
