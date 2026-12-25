// Shared fallback for problems with no site override and pages without fresh metadata.
export const DEFAULT_CHALLENGE_MINUTES = 8;
export const MAX_CHALLENGE_MINUTES = 180;

export function isChallengeMinutes(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_CHALLENGE_MINUTES;
}

export function challengeMinutes(value: unknown) {
    return isChallengeMinutes(value) ? value : DEFAULT_CHALLENGE_MINUTES;
}
