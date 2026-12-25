import { Context, SettingModel, SystemModel, ValidationError } from 'hydrooj';
import { challengeMinutes, DEFAULT_CHALLENGE_MINUTES, isChallengeMinutes, MAX_CHALLENGE_MINUTES } from '../model/challenge-policy';

const key = 'oi33.challengeMinutes';
const help = `默认每题 ${DEFAULT_CHALLENGE_MINUTES} 分钟。每行填写“域 ID/题目数字 ID 分钟数”，例如 system/2 12 表示主域中 ID 为 2 的题目限时 12 分钟。时长为 1 至 ${MAX_CHALLENGE_MINUTES} 的整数，删除该行即可恢复默认。`;

// Use the canonical document ID so aliases, renames and contest links agree.
function parseOverrides(value: string) {
    const entries = new Map<string, number>();
    if (typeof value !== 'string') throw new ValidationError(key, null, help);
    for (const [index, line] of value.split(/\r?\n/).entries()) {
        if (!line.trim()) continue;
        const match = line.trim().match(/^([^\/\s]+\/([1-9]\d*))\s+([1-9]\d*)$/);
        if (!match || !Number.isSafeInteger(+match[2]) || !isChallengeMinutes(+match[3]) || entries.has(match[1])) {
            throw new ValidationError(key, null, `第 ${index + 1} 行格式有误或题目重复。${help}`);
        }
        entries.set(match[1], +match[3]);
    }
    return entries;
}

export function apply(ctx: Context) {
    // Hydro's own system settings page requires PRIV_EDIT_SYSTEM and sudo.
    ctx.inject(['setting'], (c) => {
        c.setting.SystemSetting(SettingModel.Setting('setting_basic', key, '', 'textarea', '限时挑战单题时长', help));
    });
    ctx.on('handler/before/SystemSetting#post', (h: any) => {
        const value = h.args.oi33?.challengeMinutes;
        if (value !== undefined) parseOverrides(value);
    });

    let cached: unknown;
    let overrides = new Map<string, number>();
    ctx.on('handler/after/ProblemDetail#get', (h: any) => {
        if (!h.pdoc || h.response.template !== 'problem_detail.html' || h.response.redirect
            || h.response.status >= 300 || !h.UiContext) return;
        const raw = SystemModel.get(key) ?? '';
        if (raw !== cached) {
            // A malformed out-of-band setting must not break any problem page.
            try { overrides = parseOverrides(raw); } catch { overrides = new Map(); }
            cached = raw;
        }
        h.UiContext.oi33ChallengeMinutes = challengeMinutes(overrides.get(`${h.pdoc.domainId}/${h.pdoc.docId}`));
    });
}
