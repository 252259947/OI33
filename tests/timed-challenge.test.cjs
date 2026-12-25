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

function settingsHarness() {
    const deps = {}, hooks = {}, rows = new Map(), logs = [];
    class ForbiddenError extends Error {}
    class ValidationError extends Error {}
    const matches = (row, filter) => row && Object.entries(filter).every(([key, value]) => row[key] === value);
    const coll = {
        async findOne(filter) { return [...rows.values()].find(row => matches(row, filter)) || null; },
        async insertOne(row) {
            if (rows.has(row._id)) throw Object.assign(new Error('duplicate'), { code: 11000 });
            rows.set(row._id, row);
        },
        async updateOne(filter, update) {
            const row = rows.get(filter._id);
            if (!matches(row, filter)) return { matchedCount: 0 };
            Object.assign(row, update.$set);
            return { matchedCount: 1 };
        },
        async deleteOne(filter) {
            return { deletedCount: Number(matches(rows.get(filter._id), filter) && rows.delete(filter._id)) };
        },
        async deleteMany(filter) { for (const [id, row] of rows) if (matches(row, filter)) rows.delete(id); },
    };
    const compile = (file) => {
        const source = require('node:fs').readFileSync(path.join(__dirname, '..', file), 'utf8');
        const code = require('esbuild').transformSync(source, { loader: 'ts', format: 'cjs' }).code;
        const mod = { exports: {} };
        new Function('module', 'require', code)(mod, name => {
            assert.ok(deps[name], 'unexpected dependency ' + name);
            return deps[name];
        });
        return mod.exports;
    };
    deps.hydrooj = { ForbiddenError, ValidationError, db: {
        collection(name) { assert.equal(name, 'oi33_problem_challenge'); return coll; },
    } };
    deps['./log'] = { addLog: async item => logs.push(item) };
    deps['./challenge-policy'] = deps['../model/challenge-policy'] = compile('model/challenge-policy.ts');
    const model = deps['../model/problem-challenge'] = compile('model/problem-challenge.ts');
    deps['../model/account-password'] = { isAccountAdmin: u => !!u.privAll || u.realname_flag >= 2 };
    deps['./enrollment'] = { requireAccountMutationOrigin(h) { if (!h.sameOrigin) throw new ForbiddenError(); } };
    compile('handler/timed-challenge.ts').apply({ on(name, fn) { hooks[name] = fn; } });
    const problem = { _id: 'id1', domainId: 'system', docId: 2, pid: 'P1001' };
    const admin = { _id: 3, realname_flag: 2 };
    function handler(body = {}, user = admin, pdoc = problem) {
        return { pdoc, user, domain: { _id: pdoc.domainId }, request: { body }, sameOrigin: true,
            args: { domainId: pdoc.domainId, ...body }, UiContext: {},
            response: { template: 'problem_edit.html', body: {}, addHeader() {} } };
    }
    const before = hooks['handler/before/ProblemEdit#post'];
    const finish = async h => {
        h.response.redirect = '/p/' + h.pdoc.pid;
        await hooks['handler/after/ProblemEdit#post'](h);
    };
    const form = (value, old = '8') => ({ oi33ChallengeMinutes: value, oi33OriginalChallengeMinutes: old });
    return { admin, handler, hooks, before, finish, model, problem, rows, logs, form, ForbiddenError, ValidationError };
}

test('only site admins see and can change the duration through normal problem editing', async () => {
    const { handler, hooks, before, finish, rows, form, ForbiddenError, ValidationError } = settingsHarness();
    const get = hooks['handler/after/ProblemEdit#get'];
    for (const user of [{ _id: 4, role: 'root' }, { _id: 5, role: 'coach' }, { _id: 6, realname_flag: 1 }]) {
        const edit = handler({}, user);
        await get(edit);
        assert.equal(edit.response.body.oi33ChallengeForm, undefined);
        await assert.rejects(before(handler(form('15'), user)), ForbiddenError);
        await before(edit);
        await finish(edit);
    }
    for (const user of [{ _id: 3, privAll: true }, { _id: 9, realname_flag: 2 }, { _id: 10, realname_flag: 3 }]) {
        const edit = handler({}, user);
        await get(edit);
        assert.deepEqual(edit.response.body.oi33ChallengeForm, { minutes: 8, defaultMinutes: 8, maxMinutes: 180 });
    }
    for (const value of [0, -1, 1.2, 181, false, null, '2.5', '1e2', '9x', [], ['1'], {}]) {
        await assert.rejects(before(handler(form(value))), ValidationError);
    }
    await assert.rejects(before({ ...handler(form(10)), sameOrigin: false }), ForbiddenError);
    await assert.rejects(before({ ...handler(form(10)), domain: { _id: 'other' } }), ForbiddenError);
    const failed = handler(form(12));
    await before(failed);
    await hooks['handler/after/ProblemEdit#post'](failed);
    failed.response.status = 403;
    await finish(failed);
    assert.equal(rows.size, 0);
});

test('per-problem duration survives renames and concurrent edits, then clears to eight minutes', async () => {
    const { hooks, handler, model, problem, rows, logs, before, finish, form, ValidationError } = settingsHarness();
    const minutes = model.problemChallengeMinutes;
    const a = handler(form('12')), b = handler(form('1'));
    await Promise.all([before(a), before(b)]);
    await finish(a);
    await assert.rejects(finish(b), ValidationError);
    assert.equal(await minutes({ ...problem, pid: 'P9999' }), 12);
    assert.equal(await minutes({ ...problem, _id: 'replacement' }), 8);
    assert.equal(await minutes({ ...problem, domainId: 'other' }), 8);
    const detail = handler();
    detail.response.template = 'problem_detail.html';
    detail.args.oi33ChallengeMinutes = 50;
    await hooks['handler/after/ProblemDetail#get'](detail);
    assert.deepEqual(detail.UiContext, { oi33ChallengeMinutes: 12 });
    await assert.rejects(before(handler(form(15))), ValidationError);
    for (const input of [{}, form('8'), form('12', '12')]) {
        const unchanged = handler(input);
        await before(unchanged);
        await finish(unchanged);
    }
    assert.equal(await minutes(problem), 12);
    assert.equal(logs.length, 1);
    const change = handler(form('180', '12'));
    await before(change);
    await finish(change);
    assert.equal(await minutes(problem), 180);
    await assert.rejects(model.saveProblemChallenge(problem, 12, 9, 3), ValidationError);
    await assert.rejects(model.saveProblemChallenge(problem, 12, 8, 3), ValidationError);
    const reset = handler(form('', '180'));
    await before(reset);
    await finish(reset);
    assert.equal(await minutes(problem), 8);
    assert.equal(rows.size, 0);
    assert.equal(logs.length, 3);
    await model.saveProblemChallenge(problem, 8, 1, 3);
    await hooks['problem/delete']('other', problem.docId);
    assert.equal(await minutes(problem), 1);
    await hooks['problem/delete']('system', problem.docId);
    assert.equal(await minutes(problem), 8);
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
