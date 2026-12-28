// Custom UI for video player

import { extractAssignedFunctions } from "../utils/ASTParser.js";
import { configRead } from "../config.js";
import { ButtonRenderer } from "./ytUI.js";
import { canAutoTranslate, getPreferredTranslationLanguage } from "../features/autoTranslateSubtitles.js";
import { t } from 'i18next';

const LOG_PREFIX = '[TizenTube customUI]';
const TIZENTUBE_BUTTON_TYPES = {
    PIP: 'TRANSPORT_CONTROLS_BUTTON_TYPE_PIP',
    SPEED: 'TRANSPORT_CONTROLS_BUTTON_TYPE_SPEED',
    QUICK_TRANSLATE: 'TRANSPORT_CONTROLS_BUTTON_TYPE_QUICK_TRANSLATE',
};

function findPlayerActionsKey() {
    if (!window._yttv) return null;
    const keys = Object.keys(window._yttv);

    // Prefer a component constructor with prototype.template so we never match helper functions.
    const exactMatch = keys.find((key) => {
        const fn = window._yttv[key];
        return typeof fn === 'function'
            && fn.prototype
            && typeof fn.prototype.template === 'function'
            && fn.toString().includes('TRANSPORT_CONTROLS_BUTTON_TYPE_FEATURED_ACTION');
    });
    if (exactMatch) return exactMatch;

    return keys.find((key) => {
        const fn = window._yttv[key];
        return typeof fn === 'function'
            && fn.prototype
            && typeof fn.prototype.template === 'function'
            && fn.toString().includes('props.data.engagementActions');
    }) || null;
}

function extractMethodNames(ctorSource) {
    const functions = extractAssignedFunctions(ctorSource);
    const instanceFuncs = functions.filter((func) => func.left && func.left.startsWith('this.'));

    // In newer YouTube TV builds, both the popup menu builder (e.g. this.Aa, which checks VIDEO_QUALITY)
    // and the actual button bar builder (e.g. this.na) mention TRANSPORT_CONTROLS_BUTTON_TYPE_PLAYBACK_SETTINGS.
    const playbackSettingsMatches = instanceFuncs.filter((func) =>
        func.rhs.includes('TRANSPORT_CONTROLS_BUTTON_TYPE_PLAYBACK_SETTINGS')
    );
    const settingActionFunc =
        playbackSettingsMatches.find((func) => !func.rhs.includes('VIDEO_QUALITY'))
        || playbackSettingsMatches[playbackSettingsMatches.length - 1];

    const previousButtonFunc = instanceFuncs.find((func) => {
        if (!func.rhs.includes('skipNextButton')) return false;
        const skipNextIdx = func.rhs.indexOf('skipNextButton');
        const skipPrevIdx = func.rhs.indexOf('skipPreviousButton');
        return skipPrevIdx > skipNextIdx;
    });

    const nextButtonFunc = instanceFuncs.find((func) => {
        if (!func.rhs.includes('skipPreviousButton')) return false;
        const skipNextIdx = func.rhs.indexOf('skipNextButton');
        const skipPrevIdx = func.rhs.indexOf('skipPreviousButton');
        return skipNextIdx > skipPrevIdx;
    });

    const engagementActionFunc = instanceFuncs.find((func) =>
        func.rhs.includes('props.data.engagementActions')
    );

    const getName = (func) => (func && func.left ? func.left.split('.')[1] : null);

    return {
        settingActionGroup: getName(settingActionFunc),
        previousButtonName: getName(previousButtonFunc),
        nextButtonName: getName(nextButtonFunc),
        engagementActionButton: getName(engagementActionFunc),
    };
}

function patchInstance(inst, names) {
    if (!inst || inst.__ttActionsPatched) return;
    inst.__ttActionsPatched = true;

    const { settingActionGroup, previousButtonName, nextButtonName, engagementActionButton } = names;

    if (settingActionGroup && typeof inst[settingActionGroup] === 'function') {
        const origSettingActionGroup = inst[settingActionGroup];
        inst[settingActionGroup] = function () {
            const res = origSettingActionGroup.apply(this, arguments);
            try {
                if (!configRead('enablePatchingVideoPlayer')) return res;
                const list = Array.isArray(res) ? res.slice() : [];
                const filtered = list.filter((item) => item && item.type !== TIZENTUBE_BUTTON_TYPES.PIP);
                if (!configRead('enableMPButton')) {
                    return filtered;
                }
                const usePip = configRead('enableSwapMPWithPIP');
                const pipCommand = {
                    type: TIZENTUBE_BUTTON_TYPES.PIP,
                    button: {
                        buttonRenderer: ButtonRenderer(
                            false,
                            usePip ? t('player.pictureInPicture') : t('player.miniPlayer'),
                            'CLEAR_COOKIES',
                            {
                                customAction: {
                                    action: usePip ? 'ENTER_PIP' : 'ENTER_MP',
                                },
                            }
                        ),
                    },
                };
                const idx = filtered.findIndex((item) => item && item.type === 'TRANSPORT_CONTROLS_BUTTON_TYPE_PLAYBACK_SETTINGS');
                if (idx !== -1) {
                    filtered.splice(idx, 0, pipCommand);
                } else {
                    filtered.push(pipCommand);
                }
                return filtered;
            } catch (e) {
                console.warn(`${LOG_PREFIX} settingActionGroup wrapper error:`, e);
                return res;
            }
        };
    }

    if (engagementActionButton && typeof inst[engagementActionButton] === 'function') {
        const origEngagementActionButton = inst[engagementActionButton];
        inst[engagementActionButton] = function () {
            const res = origEngagementActionButton.apply(this, arguments);
            try {
                if (!configRead('enablePatchingVideoPlayer')) return res;
                let list = Array.isArray(res) ? res.slice() : [];
                // Remove any previously injected TizenTube buttons so updates never duplicate entries.
                list = list.filter((item) => item
                    && item.type !== TIZENTUBE_BUTTON_TYPES.SPEED
                    && item.type !== TIZENTUBE_BUTTON_TYPES.QUICK_TRANSLATE
                );

                if (!configRead('enableSuperThanksButton')) {
                    list = list.filter((item) =>
                        item.type !== 'TRANSPORT_CONTROLS_BUTTON_TYPE_SUPER_THANKS'
                        && item.type !== 'TRANSPORT_CONTROLS_BUTTON_TYPE_SHOPPING'
                    );
                }

                if (!configRead('enableAIAskButton')) {
                    list = list.filter((item) => item.type !== 'TRANSPORT_CONTROLS_BUTTON_TYPE_YOUCHAT_BUTTON');
                }

                if (configRead('enableSpeedControlsButton')) {
                    list.push({
                        type: TIZENTUBE_BUTTON_TYPES.SPEED,
                        button: {
                            buttonRenderer: ButtonRenderer(
                                false,
                                t('player.playbackSpeed.button'),
                                'SPEEDOMETER',
                                {
                                    customAction: {
                                        action: 'TT_SPEED_SETTINGS_SHOW',
                                    },
                                }
                            ),
                        },
                    });
                }

                if (configRead('enableQuickTranslateAction')) {
                    const preferredLanguage = getPreferredTranslationLanguage();
                    const hasSubtitles = canAutoTranslate();
                    list.push({
                        type: TIZENTUBE_BUTTON_TYPES.QUICK_TRANSLATE,
                        button: {
                            buttonRenderer: ButtonRenderer(
                                !hasSubtitles,
                                t('player.subtitles.translateTo', { language: preferredLanguage.name }),
                                'TRANSLATE',
                                {
                                    customAction: {
                                        action: 'TT_QUICK_TRANSLATE_SUBTITLES',
                                    },
                                }
                            ),
                        },
                    });
                }

                return list;
            } catch (e) {
                console.warn(`${LOG_PREFIX} engagementActionButton wrapper error:`, e);
                return res;
            }
        };
    }

    if (previousButtonName && typeof inst[previousButtonName] === 'function') {
        const origPrevious = inst[previousButtonName];
        inst[previousButtonName] = function () {
            if (!configRead('enablePatchingVideoPlayer') || !configRead('enablePreviousNextButtons')) {
                return origPrevious.apply(this, arguments);
            }
            return ButtonRenderer(
                false,
                t('player.previous'),
                'SKIP_PREVIOUS',
                {
                    signalAction: {
                        signal: 'PLAYER_PLAY_PREVIOUS',
                    },
                }
            );
        };
    }

    if (nextButtonName && typeof inst[nextButtonName] === 'function') {
        const origNext = inst[nextButtonName];
        inst[nextButtonName] = function () {
            if (!configRead('enablePatchingVideoPlayer') || !configRead('enablePreviousNextButtons')) {
                return origNext.apply(this, arguments);
            }
            return ButtonRenderer(
                false,
                t('player.next'),
                'SKIP_NEXT',
                {
                    signalAction: {
                        signal: 'PLAYER_PLAY_NEXT',
                    },
                }
            );
        };
    }
}

function applyPatches() {
    if (!window._yttv) {
        setTimeout(applyPatches, 250);
        return;
    }

    const key = findPlayerActionsKey();
    if (!key) {
        setTimeout(applyPatches, 250);
        return;
    }

    const origMethod = window._yttv[key];
    if (origMethod.prototype.template.__ttPatched) {
        return;
    }

    let names;
    try {
        names = extractMethodNames(origMethod.toString());
    } catch (e) {
        console.warn(`${LOG_PREFIX} Failed to parse YtlrPlayerActionsContainer:`, e);
        return;
    }

    if (!names.settingActionGroup && !names.engagementActionButton && !names.previousButtonName && !names.nextButtonName) {
        console.warn(`${LOG_PREFIX} Could not locate any action methods on`, key);
        return;
    }

    // Patch prototype.template instead of replacing the constructor so:
    // 1. Static properties (X, aa, I) and _.bz() registry references stay intact.
    // 2. Already-mounted ytlr-player-actions-container instances get patched on next render.
    // 3. All settings are evaluated dynamically without mutating _.Qf memoized arrays.
    const origTemplate = origMethod.prototype.template;
    const patchedTemplate = function () {
        try {
            patchInstance(this, names);
        } catch (e) {
            console.warn(`${LOG_PREFIX} Failed to patch instance:`, e);
        }
        return origTemplate.apply(this, arguments);
    };
    patchedTemplate.__ttPatched = true;
    origMethod.prototype.template = patchedTemplate;

    console.info(`${LOG_PREFIX} Patched ${key}.prototype.template:`, names);
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
    applyPatches();
} else {
    window.addEventListener('DOMContentLoaded', applyPatches);
    window.addEventListener('load', applyPatches);
}