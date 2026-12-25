import { isPendingRecord } from './record-result-recovery';

type Submission = { type: string; rid?: string };
type Pending = { rid: string; elapsed: number };
export type Attempt = { start: number; minutes: number; pending: Pending[]; posting?: number };
export type RecordScope = { uid: number; domain: string; pid: number; contest?: string };

export const MAX_MINUTES = 180;
const validRid = (rid: unknown): rid is string => typeof rid === 'string' && /^[a-f\d]{24}$/i.test(rid);
export const validMinutes = (minutes: number) => Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES;
export const remaining = (attempt: Attempt, now: number) => attempt.start + attempt.minutes * 60000 - now;

export function formatTime(ms: number) {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
    if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
    return parts.map((n) => String(n).padStart(2, '0')).join(':');
}

export function readAttempt(raw: string | null, now: number): { attempt: Attempt; code: string } | null {
    if (!raw) return null;
    try {
        const { start, minutes, pending, code } = JSON.parse(raw);
        if (!Number.isSafeInteger(start) || start <= 0 || start > now || !validMinutes(minutes)
            || typeof code !== 'string' || !Array.isArray(pending)
            || pending.some((p) => !validRid(p?.rid) || !Number.isInteger(p.elapsed)
                || p.elapsed < 0 || p.elapsed >= minutes * 60000)) return null;
        // A POST without a returned id cannot be matched safely after reload.
        return { attempt: { start, minutes, pending }, code };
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
