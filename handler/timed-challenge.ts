import { Context, ForbiddenError, ValidationError } from 'hydrooj';
import { isAccountAdmin } from '../model/account-password';
import { DEFAULT_CHALLENGE_MINUTES, isChallengeMinutes, MAX_CHALLENGE_MINUTES } from '../model/challenge-policy';
import { clearProblemChallenge, problemChallengeMinutes, saveProblemChallenge, staleDuration } from '../model/problem-challenge';
import { requireAccountMutationOrigin } from './enrollment';

function parseMinutes(value: unknown) {
    const minutes = typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
    if (!isChallengeMinutes(minutes)) {
        throw new ValidationError('挑战时长', null, `请输入 1 至 ${MAX_CHALLENGE_MINUTES} 之间的整数分钟。`);
    }
    return minutes;
}

export function apply(ctx: Context) {
    ctx.on('handler/after/ProblemDetail#get', async (h: any) => {
        if (!h.pdoc || h.response.template !== 'problem_detail.html' || h.response.redirect
            || h.response.status >= 300 || !h.UiContext) return;
        h.UiContext.oi33ChallengeMinutes = await problemChallengeMinutes(h.pdoc);
    });

    ctx.on('handler/after/ProblemEdit#get', async (h: any) => {
        if (!h.pdoc || h.response.template !== 'problem_edit.html' || h.response.redirect || h.response.status >= 300) return;
        h.response.addHeader('Cache-Control', 'private, no-store');
        if (!isAccountAdmin(h.user)) return;
        h.response.body.oi33ChallengeForm = {
            minutes: await problemChallengeMinutes(h.pdoc),
            defaultMinutes: DEFAULT_CHALLENGE_MINUTES,
            maxMinutes: MAX_CHALLENGE_MINUTES,
        };
    });

    ctx.on('handler/before/ProblemEdit#post', async (h: any) => {
        const body = h.request.body;
        if (h.args.operation || body?.oi33ChallengeMinutes === undefined) return;
        if (!isAccountAdmin(h.user) || !h.domain?._id || h.domain._id !== h.pdoc?.domainId || h.args.domainId !== h.domain._id) {
            throw new ForbiddenError('仅 OJ 站点管理员可以修改本题的挑战时长。');
        }
        requireAccountMutationOrigin(h);
        const minutes = body.oi33ChallengeMinutes === '' ? DEFAULT_CHALLENGE_MINUTES : parseMinutes(body.oi33ChallengeMinutes);
        const previous = parseMinutes(body.oi33OriginalChallengeMinutes);
        // Editing a title from an old tab must not reset a newer duration.
        if (minutes === previous) return;
        if (previous !== await problemChallengeMinutes(h.pdoc)) throw staleDuration();
        h.oi33ChallengeChange = { previous, minutes };
    });

    ctx.on('handler/after/ProblemEdit#post', async (h: any) => {
        const change = h.oi33ChallengeChange;
        // Only persist after the native problem editor has accepted the edit.
        if (!change || !h.response.redirect || h.response.status >= 400) return;
        await saveProblemChallenge(h.pdoc, change.previous, change.minutes, h.user._id);
    });

    ctx.on('problem/delete', clearProblemChallenge);
}
