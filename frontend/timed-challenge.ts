import { isPendingRecord } from './record-result-recovery';
import { challengeMinutes } from '../model/challenge-policy';

type Submission = { type: string; rid?: string };
type Pending = { rid: string; elapsed: number };
export type Attempt = { start: number; minutes: number; pending: Pending[]; posting?: number };
export type RecordScope = { uid: number; domain: string; pid: number; contest?: string };

const validRid = (rid: unknown): rid is string => typeof rid === 'string' && /^[a-f\d]{24}$/i.test(rid);
export const remaining = (attempt: Attempt, now: number) => attempt.start + attempt.minutes * 60000 - now;

export function formatTime(ms: number) {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
    if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
    return parts.map((n) => String(n).padStart(2, '0')).join(':');
}

export function readAttempt(raw: string | null, now: number, configuredMinutes: unknown): { attempt: Attempt; code: string } | null {
    if (!raw) return null;
    try {
        // Ignore the duration in old snapshots. Reloads use the site's limit
        // from the original start, without granting another full countdown.
        const { start, pending, code } = JSON.parse(raw);
        const minutes = challengeMinutes(configuredMinutes);
        if (!Number.isSafeInteger(start) || start <= 0 || start > now
            || typeof code !== 'string' || !Array.isArray(pending)
            || pending.some((p) => !validRid(p?.rid) || !Number.isSafeInteger(p.elapsed)
                || p.elapsed < 0 || p.elapsed > now - start)) return null;
        // A POST without a returned id cannot be matched safely after reload.
        const inTime = pending.filter((p: Pending) => p.elapsed < minutes * 60000);
        return { attempt: { start, minutes, pending: inTime }, code };
    } catch { return null; }
}

// Hydro serializes POSTs. Only a request begun in this IDE before the
// deadline qualifies, even when the acknowledgement or judge arrives later.
export function trackSubmission(attempt: Attempt, action: Submission, now: number) {
    if (action.type === 'SCRATCHPAD_POST_SUBMIT_PENDING') {
        if (now >= attempt.start && remaining(attempt, now) > 0) attempt.posting = now - attempt.start;
    } else if (action.type === 'SCRATCHPAD_POST_SUBMIT_FULFILLED' || action.type === 'SCRATCHPAD_POST_SUBMIT_REJECTED') {
        if (action.type === 'SCRATCHPAD_POST_SUBMIT_FULFILLED' && attempt.posting != null && validRid(action.rid)) {
            attempt.pending.push({ rid: action.rid, elapsed: attempt.posting });
        }
        delete attempt.posting;
    }
}

export function resolveRecords(attempt: Attempt, items: Record<string, any>, scope: RecordScope): number | undefined {
    let accepted: number | undefined;
    attempt.pending = attempt.pending.filter(({ rid, elapsed }) => {
        const record = items[rid];
        if (isPendingRecord(record)) return true;
        if (record.status === 1 && record._id === rid && record.uid === scope.uid
            && record.domainId === scope.domain && record.pid === scope.pid
            && (record.contest || undefined) === scope.contest && !record.pretest) {
            accepted = Math.min(accepted ?? elapsed, elapsed);
        }
        return false;
    });
    return accepted;
}
