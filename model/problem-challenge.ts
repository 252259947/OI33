import { db, ObjectId, ProblemDoc, ValidationError } from 'hydrooj';
import { challengeMinutes, DEFAULT_CHALLENGE_MINUTES, isChallengeMinutes } from './challenge-policy';
import { addLog } from './log';

type Problem = Pick<ProblemDoc, '_id' | 'domainId' | 'docId'>;
interface ProblemChallenge {
    _id: ObjectId;
    domainId: string;
    docId: number;
    minutes: number;
    updatedAt: Date;
    operator: number;
}
declare module 'hydrooj' { interface Collections { oi33_problem_challenge: ProblemChallenge } }
const limits = db.collection('oi33_problem_challenge');

// Hydro can reuse the last numeric ID after deletion. The document ObjectId
// follows edits and renames, but never follows a new problem with the same ID.
function identity({ _id, domainId, docId }: Problem) {
    return { _id, domainId, docId };
}

export async function problemChallengeMinutes(problem: Problem) {
    return challengeMinutes((await limits.findOne(identity(problem), { projection: { minutes: 1 } }))?.minutes);
}

export function staleDuration() {
    return new ValidationError('挑战时长', null, '时长已被其他管理员修改，请刷新后重试。');
}

export async function saveProblemChallenge(problem: Problem, previous: number, minutes: number, operator: number) {
    if (!isChallengeMinutes(previous) || !isChallengeMinutes(minutes)) throw new ValidationError('挑战时长');
    if (previous === minutes) return;
    const key = identity(problem);
    const change = { minutes, updatedAt: new Date(), operator };
    // No row means the site default. Conditional writes also protect two
    // simultaneous edits that passed the pre-save check at the same time.
    if (previous === DEFAULT_CHALLENGE_MINUTES) {
        try { await limits.insertOne({ ...key, ...change }); }
        catch (error: any) {
            if (error?.code === 11000) throw staleDuration();
            throw error;
        }
    } else if (minutes === DEFAULT_CHALLENGE_MINUTES) {
        if (!(await limits.deleteOne({ ...key, minutes: previous })).deletedCount) throw staleDuration();
    } else {
        if (!(await limits.updateOne({ ...key, minutes: previous }, { $set: change })).matchedCount) throw staleDuration();
    }
    await addLog({ type: 'education', action: 'problem_challenge_minutes', domainId: key.domainId, operator,
        reason: `题目 ID ${key.docId}，${previous} 分钟改为 ${minutes} 分钟` });
}

export async function clearProblemChallenge(domainId: string, docId: number) {
    await limits.deleteMany({ domainId, docId });
}
