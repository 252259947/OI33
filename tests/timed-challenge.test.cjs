const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');

function load(name) {
    const code = buildSync({ entryPoints: [path.join(__dirname, '../frontend/' + name + '.ts')],
        bundle: true, write: false, format: 'cjs', external: ['@hydrooj/ui-default/*'] }).outputFiles[0].text;
    const mod = { exports: {} };
    new Function('module', 'exports', code)(mod, mod.exports);
    return mod.exports;
}
const { formatTime, readAttempt, remaining, resolveRecords, trackSubmission } = load('timed-challenge');
const { createEditorDraftReducer } = load('editor-draft-guard');
const rid = '6b2e36000000000000000001', other = '6b2e36000000000000000002';
const scope = { uid: 42, pid: 1, domain: 'system' };
const record = { _id: rid, pid: 1, uid: 42, domainId: 'system', status: 1 };
const pending = { type: 'SCRATCHPAD_POST_SUBMIT_PENDING' };
const done = { type: 'SCRATCHPAD_POST_SUBMIT_FULFILLED', rid };
const fresh = () => ({ start: 1000, minutes: 1, pending: [] });

test('site overrides follow the server problem identity only and do not expose other durations', () => {
    const code = buildSync({ entryPoints: [path.join(__dirname, '../handler/timed-challenge.ts')],
        bundle: true, write: false, format: 'cjs', external: ['hydrooj'] }).outputFiles[0].text;
    const mod = { exports: {} }, hooks = {}, settings = [];
    let config;
    const key = 'oi33.challengeMinutes';
    class ValidationError extends Error {}
    new Function('module', 'require', code)(mod, (name) => {
        assert.equal(name, 'hydrooj');
        return { ValidationError, SettingModel: { Setting: (...args) => args },
            SystemModel: { get(k) { assert.equal(k, key); return config; } } };
    });
    mod.exports.apply({
        inject(services, run) { run({ setting: { SystemSetting(s) { settings.push(s); } } }); },
        on(name, callback) { hooks[name] = callback; },
    });
    assert.deepEqual(settings[0].slice(0, 4), ['setting_basic', key, '', 'textarea']);
    const validate = (value) => hooks['handler/before/SystemSetting#post']({ args: { oi33: { challengeMinutes: value } } });
    const get = (domainId, docId, extra = {}) => {
        const h = { pdoc: { domainId, docId }, args: { domainId: 'system', pid: 2, minutes: 90 },
            response: { template: 'problem_detail.html' }, UiContext: {}, ...extra };
        hooks['handler/after/ProblemDetail#get'](h);
        return h.UiContext;
    };
    assert.deepEqual(get('system', 2), { oi33ChallengeMinutes: 8 });
    for (const invalid of [null, 8, {}, 'system/2 0', 'system/2 -1', 'system/2 1.5', 'system/2 181',
        'system/0 5', 'system/2 12\nsystem/2 15', 'system/2 5 1', 'system/3', 'system/9007199254740993 1']) {
        assert.throws(() => validate(invalid), ValidationError);
    }
    config = 'system/2 12\r\n\n school/2 16 \n system/34 1\n system/35 180';
    validate(config);
    assert.deepEqual(get('system', 2), { oi33ChallengeMinutes: 12 });
    assert.deepEqual(get('school', 2), { oi33ChallengeMinutes: 16 });
    assert.deepEqual(get('system', 5), { oi33ChallengeMinutes: 8 });
    assert.deepEqual(get('system', 2, { tdoc: { rule: 'homework' } }), { oi33ChallengeMinutes: 12 });
    assert.deepEqual(get('system', 2, { response: { template: 'problem_detail.html', status: 403 } }), {});
    config = 'malformed';
    assert.deepEqual(get('system', 2), { oi33ChallengeMinutes: 8 });
    config = 'system/2 10';
    assert.deepEqual(get('system', 2), { oi33ChallengeMinutes: 10 });
    config = '';
    validate(config);
    assert.deepEqual(get('system', 2), { oi33ChallengeMinutes: 8 });
});

test('problem duration defaults to eight minutes and never comes from the saved attempt', () => {
    const raw = JSON.stringify({ ...fresh(), code: '我的代码', minutes: 180 });
    for (const invalid of [undefined, null, 0, 0.1, 1.2, 181, -1, NaN, Infinity, '10']) {
        const { attempt } = readAttempt(raw, 1000, invalid);
        assert.equal(attempt.minutes, 8);
        assert.equal(formatTime(remaining(attempt, 1000)), '08:00');
        assert.equal(formatTime(remaining(attempt, 61000)), '07:00');
        assert.equal(remaining(attempt, 481000), 0);
    }
    for (const n of [1, 8, 12, 60, 180]) assert.equal(readAttempt(raw, 4000, n).attempt.minutes, n);
    const old = JSON.stringify({ ...fresh(), minutes: 30, code: '我的代码',
        pending: [{ rid, elapsed: 479999 }, { rid: other, elapsed: 480000 }] });
    const { attempt, code } = readAttempt(old, 751000, 8);
    assert.equal(code, '我的代码');
    assert.equal(remaining(attempt, 751000), -270000);
    assert.deepEqual(attempt.pending, [{ rid, elapsed: 479999 }]);
    assert.equal(resolveRecords(attempt, { [rid]: record }, scope), 479999);
});

test('challenge display and session restore use the original start and exact draft', () => {
    assert.equal(formatTime(59999), '01:00');
    assert.equal(formatTime(3600000), '01:00:00');
    assert.equal(formatTime(1), '00:01');
    assert.equal(formatTime(-1), '00:00');
    const attempt = fresh(), code = '/* 中文 */\r\n\tint x = 2;\n';
    trackSubmission(attempt, pending, 2500);
    trackSubmission(attempt, done, 3000);
    trackSubmission(attempt, pending, 5500);
    const saved = readAttempt(JSON.stringify({ start: attempt.start, pending: attempt.pending, code }), 60000, 1);
    assert.equal(saved.code, code);
    assert.equal(remaining(saved.attempt, 60000), 1000);
    assert.equal(remaining(saved.attempt, 61000), 0);
    assert.equal(saved.attempt.posting, undefined);
    assert.deepEqual(saved.attempt.pending, [{ rid, elapsed: 1500 }]);
    for (const corrupt of [null, '{', '{}', ...[{ start: 70000 }, { code: 5 },
        { pending: [{ rid: 'wrong' }] }, { pending: [{ rid, elapsed: 60000 }] }, { pending: [null] }]
        .map(change => JSON.stringify({ ...attempt, code, ...change }))]) {
        assert.equal(readAttempt(corrupt, 60000, 1), null);
    }
});

test('only official POST lifecycle events are surfaced, without source, and the native reducer still runs', () => {
    let calls = 0;
    const guard = createEditorDraftReducer((state, action) => {
        calls++;
        return { ...state, ui: { last: action.type } };
    }, '42/system/1', { setItem() {} });
    const old = { state: { original: 1 } };
    const pretest = guard.reducer(old, { type: 'SCRATCHPAD_POST_PRETEST_FULFILLED', payload: { rid } });
    assert.deepEqual(pretest.state, old.state);
    const starting = guard.reducer(pretest, pending);
    assert.equal(starting.state.oi33Submission.type, pending.type);
    const result = guard.reducer(starting, { type: done.type, payload: { rid, code: 'private' } });
    assert.deepEqual(result.state, { original: 1, oi33Submission: done });
    assert.equal(result.ui.last, done.type);
    const refresh = guard.reducer(result, { type: 'SCRATCHPAD_WAITING_TICK' });
    assert.equal(refresh.state.oi33Submission, result.state.oi33Submission);
    assert.equal(calls, 4);
});

test('pretests, old records, rejected requests and submissions at or after expiry do not count', () => {
    const attempt = fresh();
    trackSubmission(attempt, done, 1500);
    trackSubmission(attempt, { type: 'SCRATCHPAD_POST_PRETEST_PENDING' }, 1800);
    trackSubmission(attempt, { type: 'SCRATCHPAD_POST_PRETEST_FULFILLED', rid }, 1900);
    trackSubmission(attempt, pending, 2000);
    trackSubmission(attempt, { type: 'SCRATCHPAD_POST_SUBMIT_REJECTED' }, 2050);
    trackSubmission(attempt, done, 2100);
    trackSubmission(attempt, pending, 2200);
    trackSubmission(attempt, { ...done, rid: 'invalid' }, 2300);
    trackSubmission(attempt, pending, 61000);
    trackSubmission(attempt, done, 62000);
    assert.deepEqual(attempt.pending, []);
    assert.equal(resolveRecords(attempt, { [rid]: record }, scope), undefined);
});

test('answers can be retried and a delayed AC is credited to its on-time submission', () => {
    const attempt = fresh();
    trackSubmission(attempt, pending, 2000);
    trackSubmission(attempt, done, 2100);
    assert.equal(resolveRecords(attempt, { [rid]: { ...record, status: 2 } }, scope), undefined);
    assert.equal(attempt.pending.length, 0);
    trackSubmission(attempt, pending, 60999);
    trackSubmission(attempt, { ...done, rid: other }, 70000);
    for (const r of [undefined, { status: 0 }, { status: 20 }, { status: 21 }, { status: 22 }]) {
        assert.equal(resolveRecords(attempt, { [rid]: record, [other]: r }, scope), undefined);
        assert.equal(attempt.pending.length, 1);
    }
    assert.equal(resolveRecords(attempt, { [other]: { ...record, _id: other } }, scope), 59999);
    assert.equal(attempt.pending.length, 0);
});

test('only the same account, domain, problem and contest can finish this challenge', () => {
    const contest = '6b2e36000000000000000003';
    for (const patch of [{ _id: other }, { domainId: 'elsewhere' }, { pid: 2 }, { uid: 43 },
        { pretest: true }, { contest: '000000000000000000000000' }, { contest }, { status: 32 }]) {
        const attempt = fresh();
        trackSubmission(attempt, pending, 1000);
        trackSubmission(attempt, done, 1001);
        assert.equal(resolveRecords(attempt, { [rid]: { ...record, ...patch } }, scope), undefined);
    }
    const attempt = fresh();
    trackSubmission(attempt, pending, 1000);
    trackSubmission(attempt, done, 1001);
    assert.equal(resolveRecords(attempt, { [rid]: { ...record, contest } }, { ...scope, contest }), 0);
});
