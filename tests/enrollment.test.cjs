const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const nunjucks = require('nunjucks');

const root = path.resolve(__dirname, '..');
const enrollmentUrls = { oi33_enrollment: '/realname', oi33_enrollment_review: '/realname/review' };
const routeUrl = (name) => enrollmentUrls[name] || `/${name}`;
function loadTs(relative, dependencies = {}) {
    const code = esbuild.transformSync(fs.readFileSync(path.join(root, relative), 'utf8'), {
        loader: 'ts', format: 'cjs', target: 'node18', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code;
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', code)(mod, mod.exports, (name) => {
        if (Object.hasOwn(dependencies, name)) return dependencies[name];
        throw new Error(`Unexpected import ${relative}: ${name}`);
    });
    return mod.exports;
}
const policy = loadTs('model/enrollment-policy.ts');
const cid = '0123456789abcdef01234567';
const otherCid = '1123456789abcdef01234567';
const future = () => new Date(Date.now() + 3600000);
const temp = (extra = {}) => ({ status: 'approved', enabled: true, accountType: 'temporary',
    validUntil: future(), contestScopes: [{ domainId: 'system', contestId: cid }], ...extra });
const request = (extra = {}) => ({ uid: 10, domainId: 'system', handler: 'ProblemSubmit', method: 'post', contestId: cid, ...extra });

class FakeObjectId {
    constructor(value) { this.value = String(value); }
    toString() { return this.value; }
    toHexString() { return this.value; }
}
const copy = (v) => {
    if (v instanceof Date) return new Date(v);
    if (v instanceof RegExp) return new RegExp(v.source, v.flags);
    if (v instanceof FakeObjectId) return new FakeObjectId(v.toString());
    if (Array.isArray(v)) return v.map(copy);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, value]) => [k, copy(value)]));
    return v;
};
function same(a, b) {
    if (a instanceof FakeObjectId || b instanceof FakeObjectId) return String(a) === String(b);
    return a === b;
}
function matches(doc, query) {
    return Object.entries(query).every(([key, value]) => {
        if (key === '$or') return value.some((q) => matches(doc, q));
        if (key === '$and') return value.every((q) => matches(doc, q));
        const actual = key.split('.').reduce((current, part) => current?.[part], doc);
        if (value instanceof RegExp) return typeof actual === 'string' && value.test(actual);
        if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof FakeObjectId)) {
            return Object.entries(value).every(([op, arg]) => {
                if (op === '$in') return arg.includes(actual);
                if (op === '$nin') return !arg.includes(actual);
                if (op === '$ne') return actual !== arg;
                if (op === '$lt') return actual < arg;
                if (op === '$lte') return actual <= arg;
                if (op === '$exists') return (actual !== undefined) === arg;
                throw new Error(`Unsupported test query ${op}`);
            });
        }
        return same(actual, value);
    });
}
class MemoryCollection {
    docs = [];
    async createIndex() {}
    async findOne(query) { return copy(this.docs.find((d) => matches(d, query)) || null); }
    async insertOne(doc) {
        if (this.docs.some((d) => same(d._id, doc._id))) throw Object.assign(new Error('duplicate'), { code: 11000 });
        this.docs.push(copy(doc));
        return { insertedId: doc._id };
    }
    async updateOne(query, update, options = {}) {
        let doc = this.docs.find((d) => matches(d, query));
        const inserting = !doc && options.upsert;
        if (inserting) { doc = copy(query); this.docs.push(doc); }
        if (!doc) return { matchedCount: 0 };
        Object.assign(doc, copy(update.$set || {}));
        if (inserting) Object.assign(doc, copy(update.$setOnInsert || {}));
        for (const key of Object.keys(update.$unset || {})) delete doc[key];
        for (const [key, value] of Object.entries(update.$inc || {})) doc[key] = (doc[key] || 0) + value;
        for (const [key, value] of Object.entries(update.$push || {})) (doc[key] ||= []).push(copy(value));
        return { matchedCount: 1 };
    }
    async countDocuments(query) { return this.docs.filter((d) => matches(d, query)).length; }
    find(query) {
        let found = this.docs.filter((d) => matches(d, query));
        const cursor = { sort: () => cursor, skip: (n) => { found = found.slice(n); return cursor; },
            limit: (n) => { found = found.slice(0, n); return cursor; },
            project: (fields) => {
                found = found.map((doc) => Object.fromEntries(Object.keys(fields).filter((key) => fields[key] && key in doc)
                    .map((key) => [key, doc[key]])));
                return cursor;
            }, toArray: async () => copy(found) };
        return cursor;
    }
}
function harness() {
    const collections = {};
    const collection = (name) => collections[name] ||= new MemoryCollection();
    const logs = [];
    const reviewControl = { calls: [], run: async () => ({ decision: 'review', reason: 'configuration' }) };
    const passwordControl = { allowed: [], checked: [], resets: [], leases: [], released: [], ordinary: true, studentChecks: [], run: async () => {} };
    const userColl = collection('oi33_user');
    const userModel = loadTs('model/user.ts', {
        hydrooj: { db: { collection } }, './log': { addLog: async (entry) => logs.push(entry) },
        './moderate': { bioHashMatches: (a, b) => a === b },
        './bio-policy': loadTs('model/bio-policy.ts', { hydrooj: { PRIV: { PRIV_ALL: -1 } } }),
    });
    const model = loadTs('model/enrollment.ts', {
        hydrooj: { db: { collection } }, './log': { addLog: async (entry) => logs.push(entry) },
        './user': { userColl }, './enrollment-policy': policy,
    });
    class ForbiddenError extends Error {}
    class ValidationError extends Error { constructor(field, message, detail) { super(detail || message); this.field = field; } }
    class Handler {}
    const isAdmin = (user) => user?.role === 'root' || user?.privAll || user?.realname_flag >= 2;
    const auth = { isEducationAdmin: isAdmin, isEducationCoach: (user) => isAdmin(user) || user?.role === 'coach',
        assertEducationAdmin: (user) => { if (!isAdmin(user)) throw new ForbiddenError('admin required'); } };
    const isAccountAdmin = (user) => !!user?._id && (!!user.privAll || user.realname_flag >= 2);
    const passwordService = {
        isAccountAdmin,
        isOrdinaryStudentAccount: async (...args) => {
            passwordControl.studentChecks.push(args);
            return passwordControl.ordinary;
        },
        assertAccountAdmin: (user) => { if (!isAccountAdmin(user)) throw new ForbiddenError('account admin required'); },
        canResetStudentPassword: async (...args) => {
            passwordControl.checked.push(args);
            return passwordControl.allowed.includes(args[1]);
        },
        resetStudentPassword: async (...args) => {
            passwordControl.resets.push(args);
            return passwordControl.run(...args);
        },
        acquirePasswordChange: async (uid) => {
            const doc = await model.getEnrollment(uid);
            if (!doc) return null;
            const lease = { id: `lease-${uid}-${passwordControl.leases.length}`, revision: doc.revision,
                requiresPasswordChange: !!doc.requiresPasswordChange };
            passwordControl.leases.push(lease);
            await collection('oi33_enrollment').updateOne({ _id: uid }, { $set: { passwordOperation: { id: lease.id } } });
            return lease;
        },
        releasePasswordChange: async (uid, id) => {
            passwordControl.released.push({ uid, id });
            await collection('oi33_enrollment').updateOne({ _id: uid, 'passwordOperation.id': id }, { $unset: { passwordOperation: '' } });
        },
    };
    const requireSudo = (_target, _key, descriptor) => {
        const original = descriptor.value;
        descriptor.value = async function (...args) {
            if (!this.session?.sudo || Date.now() - this.session.sudo >= 3600000) {
                this.response.redirect = this.url('user_sudo');
                return 'cleanup';
            }
            return original.apply(this, args);
        };
        return descriptor;
    };
    const api = loadTs('handler/enrollment.ts', {
        './record-delivery': loadTs('handler/record-delivery.ts'),
        './login-feedback': loadTs('handler/login-feedback.ts'),
        hydrooj: { Handler, PRIV: { PRIV_USER_PROFILE: 1, PRIV_JUDGE: 2, PRIV_ALL: 4 }, Types: {}, param: () => (target, key, descriptor) => descriptor, requireSudo,
            ForbiddenError, ValidationError, ObjectId: FakeObjectId, db: { collection },
            RecordModel: { get: async (domainId, rid) => collection('record').findOne({ _id: rid, domainId }) },
            TokenModel: { TYPE_SESSION: 0, get: async (id) => collection('session').findOne({ _id: id }) },
            UserModel: { getById: async (_, uid) => collection('core_user').findOne({ _id: uid }) } },
        '../model/education-auth': auth, '../model/user': { userColl }, '../model/enrollment': model,
        '../model/enrollment-policy': policy,
        '../model/account-password': passwordService,
        './enrollment-name-review': { reviewEnrollmentName: async (...args) => {
            reviewControl.calls.push(copy(args));
            return reviewControl.run(...args);
        } },
    });
    function handler(name, method = 'post', args = {}, uid = 10) {
        const headers = {};
        let session = {};
        if (uid > 0 && (name.endsWith('Connection') || name === 'WebsocketEventsConnectionManager')) {
            const sid = `handshake-${uid}`;
            const sessions = collection('session');
            if (!sessions.docs.some((doc) => doc._id === sid)) sessions.docs.push({ _id: sid, uid, expireAt: future() });
            session = Object.create(sessions.docs.find((doc) => doc._id === sid));
        }
        return { constructor: { name: `${name}Handler` }, user: { _id: uid, hasPriv(priv) { return this.privAll === true && priv === 4; } }, domain: { _id: 'system' },
            args: { domainId: 'system', ...args }, request: { method, headers: { origin: 'https://oj.fixture.invalid', referer: 'https://oj.fixture.invalid/' } }, session, response: { body: {}, addHeader: (k, v) => { headers[k] = v; } },
            headers, context: { request: { protocol: 'https', host: 'oj.fixture.invalid' }, HydroContext: { user: { _id: uid }, domain: { _id: 'system' } } }, url: routeUrl,
            limitRate: async () => {},
            close(code) { this.closed = code; } };
    }
    async function hookMap() {
        const hooks = {}; const routes = [];
        await api.apply({ on: (name, fn) => { (hooks[name] ||= []).push(fn); }, Route: (...args) => routes.push(args) });
        return { hooks, routes, run: async (name, h) => { let result; for (const fn of hooks[name] || []) result = await fn(h); return result; } };
    }
    return { model, api, userModel, collection, userColl, logs, handler, hookMap, reviewControl, passwordControl, ForbiddenError, ValidationError };
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

test('installed native record handler composes queue delivery with enrollment and session checks', async () => {
    const env = harness();
    await env.userColl.insertOne({ _id: 10, realname_flag: 1 });
    const source = fs.readFileSync(path.join(root, 'node_modules/hydrooj/src/handler/record.ts'), 'utf8');
    const nativeClass = source.slice(source.indexOf('export class RecordMainConnectionHandler'), source.indexOf('export class RecordDetailConnectionHandler'));
    const deps = { ConnectionHandler: class {}, param: () => () => {}, subscribe: () => () => {}, Types: {},
        ObjectId: FakeObjectId, PERM: {}, PRIV: {}, throttle: require('lodash/throttle'), omit: require('lodash/omit'),
        user: { getById: async (_, uid) => ({ _id: uid }) }, problem: { get: async (_, pid) => ({ docId: pid }) } };
    const code = esbuild.transformSync(`const {${Object.keys(deps).join(',')}} = deps;\n${nativeClass}`, {
        loader: 'ts', format: 'cjs', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code;
    const mod = { exports: {} };
    new Function('deps', 'module', 'exports', code)(deps, mod, mod.exports);
    const h = new mod.exports.RecordMainConnectionHandler();
    const base = env.handler('RecordMainConnection', 'ws');
    delete base.constructor;
    Object.assign(h, base);
    const first = deferred(), entered = deferred(), received = [];
    h.send = async payload => {
        if (payload.rdoc.status === 21) { entered.resolve(); await first.promise; }
        received.push(payload.rdoc.status);
    };
    env.api.protectEnrollmentConnection(h);
    await h.prepare('system', undefined, undefined, undefined, undefined, true, false, false, true);
    const rdoc = { _id: new FakeObjectId(cid), uid: 10, domainId: 'system', pid: 1,
        contest: new FakeObjectId('0'.repeat(24)), input: '', code: 'private', status: 21 };
    try {
        await h.onRecordChange(rdoc);
        await entered.promise;
        await h.onRecordChange({ ...rdoc, status: 1 });
        const done = h.queueClear();
        first.resolve();
        await done;
        assert.deepEqual(received, [21, 1]);
        assert.equal(h.queue.size, 0);
        env.collection('session').docs.length = 0;
        await h.onRecordChange({ ...rdoc, status: 2 });
        assert.equal(h.closed, 4003);
        assert.deepEqual(received, [21, 1], 'revoked credentials never send another record');
    } finally {
        first.resolve();
        h.throttleQueueClear.cancel();
    }
});

async function applicant(h, extra = {}) {
    await h.collection('core_user').insertOne({ _id: 10, role: 'default', ...extra });
    return h.handler('Oi33Enrollment');
}

function submitRequest(h, req, revision = 0, realName = '张三') {
    return h.api.Oi33EnrollmentHandler.prototype.post.call(req, 'system', realName,
        'Private School', '仅申请班型', revision);
}

test('automatic name approval reuses verified identity and preserves permissions, private data and class requests', async () => {
    const h = harness();
    const snapshot = await h.model.submitEnrollment(10, 'system', { realName: '张三', school: 'Private School',
        studentId: 'Private Student ID', requestedGroups: ['仅申请班型'] }, 0);
    assert.equal(Object.hasOwn(snapshot, 'studentId'), false, 'A stale form cannot send a student ID into a new application');
    assert.equal(await h.model.completeEnrollmentNameReview(snapshot, { decision: 'pass', reason: 'pass', model: 'deepseek-chat' }), true);
    const doc = await h.model.getEnrollment(10);
    assert.equal(doc.status, 'approved');
    assert.equal(doc.revision, 2);
    assert.equal(doc.reviewedBy, 0);
    assert.equal(doc.accountType, 'regular');
    assert.equal(doc.enabled, true);
    assert.deepEqual(doc.requestedGroups, ['仅申请班型']);
    assert.deepEqual(doc.contestScopes, []);
    assert.equal(doc.autoReview.decision, 'pass');
    assert.equal(doc.autoReview.revision, 1);
    assert.equal(doc.history.at(-1).action, 'auto_approved');
    assert.equal(doc.history.at(-1).operator, 0);
    assert.equal((await h.userModel.getCheckinUser(10)).realname_flag, 1);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 1);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_enrollment_revision, 2);
    assert.equal(h.collection('core_user').docs.length, 0, 'approval must not grant core roles or privileges');
    assert.equal(h.collection('domain.user').docs.length, 0, 'class membership must not be assigned by name review');
    const publicData = JSON.stringify({ logs: h.logs, identities: await h.userModel.getUserDataByUids([10]) });
    for (const value of ['张三', 'Private School', 'Private Student ID', '仅申请班型']) assert.ok(!publicData.includes(value));
    assert.equal(await h.model.completeEnrollmentNameReview(snapshot, { decision: 'pass', reason: 'pass', model: 'deepseek-chat' }), false);
    assert.equal((await h.model.getEnrollment(10)).history.length, 2, 'repeated completion must not duplicate approval');
});

test('uncertain automatic review remains pending and keeps manual revision usable; resubmission clears its note', async () => {
    const h = harness();
    const snapshot = await h.model.submitEnrollment(10, 'system', { realName: '姓名待核实' }, 0);
    assert.equal(await h.model.completeEnrollmentNameReview(snapshot, { decision: 'review', reason: 'needs_review' }), true);
    const pending = await h.model.getEnrollment(10);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.revision, snapshot.revision);
    assert.equal(pending.reviewedBy, undefined);
    assert.equal(pending.autoReview.decision, 'review');
    assert.equal((await h.userModel.getCheckinUser(10)).realname_flag, 0);
    await h.model.reviewEnrollment(10, snapshot.revision, 'rejected', 1, '请补充姓名');
    const resubmitted = await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 2);
    assert.equal(resubmitted.revision, 3);
    assert.equal(resubmitted.autoReview, undefined);
    assert.equal(resubmitted.rejectionReason, undefined);
});

test('automatic approval requires explicit pass reason and a DeepSeek model; metadata never stores arbitrary reasons', async () => {
    for (const result of [
        { decision: 'pass', reason: 'pass' },
        { decision: 'pass', reason: 'UPSTREAM RAW SECRET', model: 'deepseek-chat' },
        { decision: 'pass', reason: 'pass', model: 'other-provider' },
        { decision: 'pass', reason: 'pass', model: 'deepseek-<script>RAW</script>' },
        { decision: 'pass', reason: 'pass', model: `deepseek-${'x'.repeat(121)}` },
        { decision: 'approved', reason: 'pass', model: 'deepseek-chat' },
        { decision: 'review', reason: 'needs_review', model: 'deepseek-chat' },
    ]) {
        const h = harness();
        const snapshot = await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 0);
        assert.equal(await h.model.completeEnrollmentNameReview(snapshot, result), true);
        const doc = await h.model.getEnrollment(10);
        assert.equal(doc.status, 'pending');
        assert.equal(doc.revision, 1);
        assert.equal(doc.autoReview.decision, 'review');
        assert.ok(!JSON.stringify({ doc, logs: h.logs }).includes('RAW'));
    }
});

test('automatic completion rejects wrong uid, domain, name or revision and never changes disabled or temporary accounts', async () => {
    for (const mutate of [
        (snapshot) => { snapshot._id = 11; },
        (snapshot) => { snapshot.domainId = 'other'; },
        (snapshot) => { snapshot.realName = '李四'; },
        (snapshot) => { snapshot.revision += 1; },
    ]) {
        const h = harness();
        const snapshot = await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 0);
        mutate(snapshot);
        const before = await h.model.getEnrollment(10);
        assert.equal(await h.model.completeEnrollmentNameReview(snapshot, { decision: 'pass', reason: 'pass', model: 'deepseek-chat' }), false);
        assert.deepEqual(await h.model.getEnrollment(10), before);
    }
    for (const fields of [{ enabled: false }, { accountType: 'temporary' }, { status: 'rejected' }, { status: 'approved' }]) {
        const h = harness();
        const snapshot = await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 0);
        await h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: fields });
        const before = await h.model.getEnrollment(10);
        assert.equal(await h.model.completeEnrollmentNameReview(snapshot, { decision: 'pass', reason: 'pass', model: 'deepseek-chat' }), false);
        assert.deepEqual(await h.model.getEnrollment(10), before);
    }
});

test('AI and manual reviewers race on the same revision: exactly one approval wins', async () => {
    const h = harness();
    const snapshot = await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 0);
    const results = await Promise.allSettled([
        h.model.completeEnrollmentNameReview(snapshot, { decision: 'pass', reason: 'pass', model: 'deepseek-chat' }),
        h.model.reviewEnrollment(10, 1, 'approved', 1),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled' && result.value !== false).length, 1);
    const doc = await h.model.getEnrollment(10);
    assert.equal(doc.status, 'approved');
    assert.equal(doc.revision, 2);
    assert.equal(doc.history.length, 2);
    assert.equal((await h.userModel.getCheckinUser(10)).realname_flag, 1);
});

test('self-submission sends only uid and normalized name to AI, then immediately opens ordinary access', async () => {
    const h = harness();
    const req = await applicant(h);
    const limits = [];
    req.limitRate = async (...args) => { limits.push(args); };
    h.reviewControl.run = async () => ({ decision: 'pass', reason: 'pass', model: 'deepseek-chat' });
    await submitRequest(h, req, 0, ' 张三 ');
    assert.deepEqual(h.reviewControl.calls, [[10, '张三']]);
    assert.deepEqual(limits.find((args) => args[0] === 'enrollment_submit'), ['enrollment_submit', 60, 3, '{{user}}'],
        'students behind a shared school IP must not throttle each other');
    assert.equal(req.response.redirect, '/realname');
    const doc = await h.model.getEnrollment(10);
    assert.equal(doc.status, 'approved');
    assert.equal(policy.decideEnrollmentAccess(doc, request()).allowed, true);
    assert.equal(doc.school, 'Private School');
    assert.equal(Object.hasOwn(doc, 'studentId'), false);
    assert.deepEqual(doc.requestedGroups, ['仅申请班型']);
    assert.equal((await h.collection('core_user').findOne({ _id: 10 })).role, 'default');
});

test('AI uncertainty and unavailable service keep the submitted identity in manual review', async () => {
    for (const mode of ['review', 'error']) {
        const h = harness();
        const req = await applicant(h);
        h.reviewControl.run = async () => {
            if (mode === 'error') throw new Error('UPSTREAM SECRET raw response');
            return { decision: 'review', reason: 'configuration' };
        };
        await submitRequest(h, req);
        const doc = await h.model.getEnrollment(10);
        assert.equal(doc.status, 'pending');
        assert.equal(doc.revision, 1);
        assert.equal(doc.autoReview.decision, 'review');
        assert.ok(!JSON.stringify({ doc, logs: h.logs }).includes('UPSTREAM SECRET'));
        assert.equal(policy.decideEnrollmentAccess(doc, request()).allowed, false);
        await h.model.reviewEnrollment(10, 1, 'approved', 1);
        assert.equal((await h.model.getEnrollment(10)).status, 'approved', 'manual fallback must remain operational');
    }
});

test('submission throttle cannot trigger an AI call or silently approve a name', async () => {
    const h = harness();
    const req = await applicant(h);
    req.limitRate = async () => { throw new Error('rate limit'); };
    await assert.rejects(submitRequest(h, req));
    assert.equal(h.reviewControl.calls.length, 0);
    assert.equal(await h.model.getEnrollment(10), null);
});

test('daily per-user and site budget limits preserve a manual application without invoking AI', async () => {
    for (const failedKey of ['enrollment_name_user_daily', 'enrollment_name_site_daily']) {
        const h = harness();
        const req = await applicant(h);
        req.limitRate = async (key) => { if (key === failedKey) throw new Error('daily limit'); };
        await submitRequest(h, req);
        const doc = await h.model.getEnrollment(10);
        assert.equal(doc.status, 'pending');
        assert.equal(doc.revision, 1);
        assert.equal(doc.autoReview.reason, 'rate_limit');
        assert.equal(h.reviewControl.calls.length, 0);
        await h.model.reviewEnrollment(10, 1, 'approved', 1);
        assert.equal((await h.model.getEnrollment(10)).status, 'approved');
    }
});

test('pre-existing pending administrators remain manual and GET/login do not batch-review older pending identities', async () => {
    const h = harness();
    const req = await applicant(h);
    await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 0);
    await h.collection('core_user').updateOne({ _id: 10 }, { $set: { role: 'root' } });
    await submitRequest(h, req, 1);
    const doc = await h.model.getEnrollment(10);
    assert.equal(doc.status, 'pending');
    assert.equal(doc.autoReview.reason, 'staff');
    assert.equal(h.reviewControl.calls.length, 0);
    const view = h.handler('Oi33Enrollment', 'get');
    await h.api.Oi33EnrollmentHandler.prototype.get.call(view);
    const hooks = await h.hookMap();
    const login = h.handler('UserLogin'); login.response.redirect = '/';
    await hooks.run('handler/after/UserLogin', login);
    assert.equal(h.reviewControl.calls.length, 0);
    assert.deepEqual(await h.model.getEnrollment(10), doc);
});

test('delayed AI cannot overwrite a manual decision, newer submission, disabled identity, changed scope or elevated role', async () => {
    const mutations = [
        async (h) => h.model.reviewEnrollment(10, 1, 'approved', 1),
        async (h) => h.model.reviewEnrollment(10, 1, 'rejected', 1, '人工退回'),
        async (h) => h.model.submitEnrollment(10, 'system', { realName: '李四' }, 1),
        async (h) => h.model.manageEnrollment(10, 1, 'disable', 1),
        async (h) => h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: { accountType: 'temporary' } }),
        async (h) => h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: { domainId: 'other' } }),
    ];
    for (const mutate of mutations) {
        const h = harness();
        const req = await applicant(h);
        const entered = deferred(); const result = deferred();
        h.reviewControl.run = async () => { entered.resolve(); return result.promise; };
        const submission = submitRequest(h, req);
        await entered.promise;
        await mutate(h);
        const before = await h.model.getEnrollment(10);
        result.resolve({ decision: 'pass', reason: 'pass', model: 'deepseek-chat' });
        await submission;
        assert.deepEqual(await h.model.getEnrollment(10), before);
    }
    const h = harness();
    const req = await applicant(h);
    const entered = deferred(); const result = deferred();
    h.reviewControl.run = async () => { entered.resolve(); return result.promise; };
    const submission = submitRequest(h, req);
    await entered.promise;
    await h.collection('core_user').updateOne({ _id: 10 }, { $set: { role: 'root' } });
    result.resolve({ decision: 'pass', reason: 'pass', model: 'deepseek-chat' });
    await submission;
    assert.equal((await h.model.getEnrollment(10)).status, 'pending');
    assert.equal((await h.collection('core_user').findOne({ _id: 10 })).role, 'root');
});

test('existing administrators, legacy identities, approved batch and temporary accounts never enter name AI', async () => {
    for (const setup of [
        async (h, req) => { req.user.role = 'root'; await h.collection('core_user').updateOne({ _id: 10 }, { $set: { role: 'root' } }); },
        async (h) => h.userColl.insertOne({ _id: 10, realname_flag: 1 }),
        async (h) => h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '张三', requiresPasswordChange: true }, 1),
        async (h) => h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '张三', accountType: 'temporary',
            contestScopes: temp().contestScopes, validUntil: future() }, 1),
    ]) {
        const h = harness(); const req = await applicant(h);
        await setup(h, req);
        const before = await h.model.getEnrollment(10);
        await assert.rejects(submitRequest(h, req, before?.revision || 0));
        assert.equal(h.reviewControl.calls.length, 0);
        assert.deepEqual(await h.model.getEnrollment(10), before);
    }
});

test('approval immediately verifies profile and fortune reads without disclosing private identity fields', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'system', { realName: 'Private name', school: 'Private school' }, 0);
    await h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: { studentId: 'S-private' } });
    const pending = (await h.userModel.getUserDataByUids([10]))[10];
    const profile = { _id: 10, uname: 'public-nickname', avatar: 'public-avatar' };
    h.userModel.mergeOi33Fields(profile, pending);
    h.userModel.anonymizeOi33Identity(profile);
    assert.equal(profile.oi33_profile_hidden, true);
    assert.equal(profile.uname, 'UID 10');
    await h.model.reviewEnrollment(10, 1, 'approved', 1);
    const verified = (await h.userModel.getUserDataByUids([10]))[10];
    const fortune = await h.userModel.getCheckinUser(10);
    assert.equal(verified.realname_flag, 1);
    assert.equal(fortune.realname_flag, 1);
    h.userModel.mergeOi33Fields(profile, verified);
    assert.equal(profile.oi33_profile_hidden, false);
    assert.equal(profile.uname, 'public-nickname');
    assert.equal(profile.avatar, 'public-avatar');
    const serialized = JSON.stringify({ verified, fortune, profile });
    for (const value of ['Private name', 'Private school', 'S-private']) assert.ok(!serialized.includes(value));
    assert.equal(verified.realName, undefined);
    assert.equal(verified.realname_name, undefined);
});

test('authoritative identity reads tolerate stale or missing compatibility data without writing on read', async () => {
    const h = harness();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: 'Private name' }, 1);
    await h.userColl.updateOne({ _id: 10 }, { $set: { realname_flag: 0, checkin_luck: 4 } });
    const count = h.logs.length;
    assert.equal((await h.userModel.getUserDataByUids([10]))[10].realname_flag, 1);
    const fortune = await h.userModel.getCheckinUser(10);
    assert.equal(fortune.realname_flag, 1);
    assert.equal(fortune.checkin_luck, 4);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 0);
    h.userColl.docs = [];
    assert.deepEqual(await h.userModel.getCheckinUser(10), { _id: 10, realname_flag: 1 });
    assert.equal(h.userColl.docs.length, 0);
    assert.equal(h.logs.length, count);
    assert.equal(await h.userModel.getCheckinUser(999), null);
    assert.deepEqual(await h.userModel.getUserDataByUids([]), {});
});

test('identity projection does not confuse verification with enablement, expiry, initial password or administrator roles', async () => {
    const h = harness();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: 'Temporary fixture', accountType: 'temporary',
        contestScopes: temp().contestScopes, validUntil: new Date(1), requiresPasswordChange: true }, 1);
    await h.model.manageEnrollment(10, 1, 'disable', 1);
    assert.equal((await h.userModel.getCheckinUser(10)).realname_flag, 1, 'verified identity is not revoked by account limits');
    assert.equal(policy.decideEnrollmentAccess(await h.model.getEnrollment(10), request()).allowed, false);
    for (const [uid, status, oldFlag, expected] of [[11, 'pending', 1, 0], [12, 'rejected', 1, 0],
        [13, 'pending', 2, 2], [14, 'rejected', 3, 3]]) {
        await h.collection('oi33_enrollment').insertOne({ _id: uid, status });
        await h.userColl.insertOne({ _id: uid, realname_flag: oldFlag });
        assert.equal((await h.userModel.getUserDataByUids([uid]))[uid].realname_flag, expected);
    }
    await h.userColl.insertOne({ _id: 15, realname_flag: 1 });
    assert.equal((await h.userModel.getCheckinUser(15)).realname_flag, 1, 'legacy verified users remain compatible');
});

test('delayed pending compatibility update cannot overwrite a later approval', async () => {
    const h = harness();
    let signal, resume;
    const blocked = new Promise((resolve) => { signal = resolve; });
    const released = new Promise((resolve) => { resume = resolve; });
    const original = h.userColl.updateOne.bind(h.userColl);
    h.userColl.updateOne = async (query, update, options) => {
        if (update.$set?.realname_flag === 0) { signal(); await released; }
        return original(query, update, options);
    };
    const submitted = h.model.submitEnrollment(10, 'system', { realName: 'Fixture' }, 0);
    await blocked;
    await h.model.reviewEnrollment(10, 1, 'approved', 1);
    resume();
    await submitted;
    assert.equal((await h.model.getEnrollment(10)).status, 'approved');
    const stored = await h.userColl.findOne({ _id: 10 });
    assert.equal(stored.realname_flag, 1);
    assert.equal(stored.realname_enrollment_revision, 2);
    assert.equal((await h.userModel.getCheckinUser(10)).realname_flag, 1);
});

test('racing creation of a missing compatibility document preserves the newer review revision', async () => {
    const h = harness();
    let signal, resume;
    const blocked = new Promise((resolve) => { signal = resolve; });
    const released = new Promise((resolve) => { resume = resolve; });
    const original = h.userColl.insertOne.bind(h.userColl);
    h.userColl.insertOne = async (doc) => {
        if (doc.realname_flag === 0) { signal(); await released; }
        return original(doc);
    };
    const submitted = h.model.submitEnrollment(10, 'system', { realName: 'Fixture' }, 0);
    await blocked;
    await h.model.reviewEnrollment(10, 1, 'approved', 1);
    resume();
    await submitted;
    assert.equal(h.userColl.docs.length, 1);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_enrollment_revision, 2);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 1);
});

test('a failed compatibility write cannot make an approved identity appear unverified', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'system', { realName: 'Fixture' }, 0);
    const original = h.userColl.updateOne.bind(h.userColl);
    h.userColl.updateOne = async (query, update, options) => {
        if (update.$set?.realname_flag === 1) throw new Error('Compatibility write interrupted');
        return original(query, update, options);
    };
    await assert.rejects(h.model.reviewEnrollment(10, 1, 'approved', 1), /interrupted/);
    assert.equal((await h.model.getEnrollment(10)).status, 'approved');
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 0);
    assert.equal((await h.userModel.getUserDataByUids([10]))[10].realname_flag, 1);
    assert.equal((await h.userModel.getCheckinUser(10)).realname_flag, 1);
});

test('pending identity blocks core writes, API and all sockets while permitting public GET', () => {
    for (const doc of [null, { ...temp(), accountType: 'regular', status: 'pending' }, { ...temp(), accountType: 'regular', status: 'rejected' }]) {
        for (const handler of ['ProblemSubmit', 'ContestDetail', 'HomeworkDetail', 'TrainingDetail', 'ArticleCreate', 'Api']) {
            assert.equal(policy.decideEnrollmentAccess(doc, request({ handler })).allowed, false, handler);
        }
        assert.equal(policy.decideEnrollmentAccess(doc, request({ method: 'get' })).allowed, true);
        assert.equal(policy.decideEnrollmentAccess(doc, request({ method: 'ws', handler: 'RecordMainConnection' })).allowed, false);
        assert.equal(policy.decideEnrollmentAccess(doc, request({ handler: 'Oi33Enrollment' })).allowed, true);
    }
});

test('legacy verified and administrators remain compatible; new document overrides legacy flag', () => {
    assert.equal(policy.decideEnrollmentAccess(null, request({ legacyVerified: true })).allowed, true);
    assert.equal(policy.decideEnrollmentAccess(null, request({ isAdmin: true })).allowed, true);
    assert.equal(policy.decideEnrollmentAccess(temp({ status: 'rejected' }), request({ isAdmin: true, legacyVerified: true })).allowed, false);
    assert.equal(policy.decideEnrollmentAccess(temp({ enabled: false }), request({ isAdmin: true })).allowed, false);
});

test('judge service exemption is privilege-gated, endpoint-exact and overridden by a personnel enrollment', async () => {
    const h = harness(); const hooks = await h.hookMap();
    for (const name of ['JudgeConnection', 'JudgeFilesDownload', 'JudgeFileUpdate']) {
        const judge = h.handler(name, 'post');
        const socket = name === 'JudgeConnection';
        await assert.rejects(h.api.enforceEnrollment(judge, socket), h.ForbiddenError);
        judge.user.hasPriv = (priv) => priv === 2;
        await h.api.enforceEnrollment(judge, socket);
        if (socket) {
            let received = 0; let sent = 0;
            judge.prepare = async () => {};
            judge.message = async () => { received++; };
            judge.send = () => { sent++; };
            h.api.protectEnrollmentConnection(judge);
            await judge.prepare(); await judge.message({ action: 'next' }); await judge.send({ task: true });
            assert.equal(received, 1); assert.equal(sent, 1);
        } else await hooks.run('handler/before-prepare', judge);
    }
    for (const name of ['ProblemSubmit', 'ContestDetail', 'EducationClasses', 'Api', 'WebsocketEventsConnectionManager', 'JudgeConnectionImpersonator']) {
        const notJudgeEndpoint = h.handler(name, 'post');
        notJudgeEndpoint.user.hasPriv = (priv) => priv === 2;
        await assert.rejects(h.api.enforceEnrollment(notJudgeEndpoint, name.includes('Connection')), h.ForbiddenError);
    }
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '临时选手', accountType: 'temporary',
        contestScopes: temp().contestScopes, validUntil: future() }, 1);
    const judge = h.handler('JudgeConnection', 'post');
    judge.user.hasPriv = (priv) => priv === 2;
    await assert.rejects(h.api.enforceEnrollment(judge, true), h.ForbiddenError);
    await h.model.manageEnrollment(10, 1, 'convert', 1);
    await h.model.manageEnrollment(10, 2, 'disable', 1);
    await assert.rejects(h.api.enforceEnrollment(judge, true), /已停用/);
    const core = fs.readFileSync(path.join(root, 'node_modules/hydrooj/src/handler/judge.ts'), 'utf8');
    for (const name of ['JudgeConnection', 'JudgeFilesDownload', 'JudgeFileUpdate']) {
        assert.ok(core.includes(`${name}Handler, builtin.PRIV.PRIV_JUDGE)`), `${name} must retain Hydro's privilege checker`);
    }
});

test('temporary scope is deny-by-default and does not permit problem/discussion/admin route mutations', () => {
    const doc = temp();
    assert.equal(policy.decideEnrollmentAccess(doc, request()).allowed, true);
    assert.equal(policy.decideEnrollmentAccess(doc, request({ contestId: otherCid })).allowed, false);
    assert.equal(policy.decideEnrollmentAccess(doc, request({ domainId: 'other' })).allowed, false);
    assert.equal(policy.decideEnrollmentAccess(doc, request({ contestId: '' })).allowed, false);
    for (const handler of ['ProblemDetail', 'ContestEdit', 'TrainingDetail', 'ArticleCreate', 'Api', 'Home']) {
        assert.equal(policy.decideEnrollmentAccess(doc, request({ handler, method: 'get' })).allowed, handler === 'ProblemDetail', handler);
        assert.equal(policy.decideEnrollmentAccess(doc, request({ handler, operation: 'delete' })).allowed, false);
    }
    assert.equal(policy.decideEnrollmentAccess(doc, request({ handler: 'ContestDetail', operation: 'attend' })).allowed, true);
    assert.equal(policy.decideEnrollmentAccess(doc, request({ handler: 'ContestDetail', operation: 'unlock' })).allowed, false);
    assert.equal(policy.decideEnrollmentAccess(doc, request({ handler: 'HomeSecurity' })).allowed, true);
});

test('expiry boundary, missing expiry, invalid date, disabled and mandatory password change fail closed', () => {
    const doc = temp({ validFrom: new Date(100), validUntil: new Date(200) });
    assert.equal(policy.enrollmentActivity(doc, 99).allowed, false);
    assert.equal(policy.enrollmentActivity(doc, 100).allowed, true);
    assert.equal(policy.enrollmentActivity(doc, 199).allowed, true);
    assert.equal(policy.enrollmentActivity(doc, 200).allowed, false);
    for (const extra of [{ validUntil: undefined }, { validUntil: 'invalid' }, { contestScopes: [] }, { enabled: false }]) {
        assert.equal(policy.enrollmentActivity(temp(extra)).allowed, false);
    }
    assert.equal(policy.decideEnrollmentAccess(temp({ requiresPasswordChange: true }), request()).allowed, false);
    assert.equal(policy.decideEnrollmentAccess(temp({ requiresPasswordChange: true }), request({ handler: 'HomeSecurity', operation: 'change_password' })).allowed, true);
});

test('application validates names and cannot request a management role or self-assign classes', async () => {
    const h = harness();
    await assert.rejects(h.model.submitEnrollment(10, 'system', { realName: '   ' }, 0));
    const doc = await h.model.submitEnrollment(10, 'system', { realName: ' 学生甲 ', requestedGroups: ['基础班', '基础班'], realname_flag: 3, accountType: 'temporary' }, 0);
    assert.equal(doc.realName, '学生甲');
    assert.equal(doc.status, 'pending');
    assert.equal(doc.accountType, 'regular');
    assert.deepEqual(doc.requestedGroups, ['基础班']);
    assert.equal(doc.realname_flag, undefined);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 0);
    assert.equal(h.collection('core_user').docs.length, 0);
    assert.ok(h.logs.every((entry) => !JSON.stringify(entry).includes('学生甲')));
});

test('resubmissions preserve legacy roster IDs privately and the student view excludes internal review data', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'system', { realName: '学生甲' }, 0);
    await h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: { studentId: 'S-private' } });
    const updated = await h.model.submitEnrollment(10, 'system', { realName: '学生乙', studentId: 'S-replacement' }, 1);
    assert.equal(updated.studentId, 'S-private');
    await h.model.completeEnrollmentNameReview(updated, { decision: 'pass', reason: 'pass', model: 'deepseek-chat' });
    const stored = await h.model.getEnrollment(10);
    const self = h.handler('Oi33Enrollment', 'get');
    await h.api.Oi33EnrollmentHandler.prototype.get.call(self);
    const student = self.response.body.enrollment;
    assert.equal(student.realName, '学生乙');
    assert.equal(student.status, 'approved');
    for (const key of ['studentId', 'history', 'autoReview', 'reviewedBy']) {
        assert.ok(Object.hasOwn(stored, key), key);
        assert.ok(!Object.hasOwn(student, key), key);
    }
    const admin = (await reviewList(h)).response.body.enrollments[0];
    assert.ok(!Object.hasOwn(admin, 'studentId'));
    assert.equal(admin.autoReview.decision, 'pass');
    assert.deepEqual(await h.model.getEnrollment(10), stored);
});

test('revision CAS prevents stale review/replay, rejection requires a reason and resubmission works', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'system', { realName: '学生甲' }, 0);
    await assert.rejects(h.model.reviewEnrollment(10, 1, 'rejected', 1, ''));
    await h.model.reviewEnrollment(10, 1, 'rejected', 1, '请核对学校');
    const updated = await h.model.submitEnrollment(10, 'system', { realName: '学生甲', school: '测试中学' }, 2);
    assert.equal(updated.school, '测试中学');
    assert.equal(updated.status, 'pending');
    assert.equal(updated.rejectionReason, undefined);
    await assert.rejects(h.model.reviewEnrollment(10, 1, 'approved', 2), /已更新/);
    const approvals = await Promise.allSettled([h.model.reviewEnrollment(10, 3, 'approved', 1), h.model.reviewEnrollment(10, 3, 'rejected', 2, '冲突操作')]);
    assert.equal(approvals.filter((result) => result.status === 'fulfilled').length, 1);
    const doc = await h.model.getEnrollment(10);
    assert.equal(doc.status, 'approved');
    assert.equal(doc.revision, 4);
    assert.equal(doc.history.length, 4);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 1);
    await assert.rejects(h.model.submitEnrollment(10, 'system', { realName: '另一个人' }, 4), /不能自行修改/);
});

test('provision is batch-idempotent but never overwrites an existing identity', async () => {
    const h = harness();
    const input = { uid: 10, domainId: 'system', realName: '学生甲', studentId: 'S01', batchId: 'batch-1', rosterKey: 'row-1',
        accountType: 'temporary', contestScopes: temp().contestScopes, validUntil: future(), requiresPasswordChange: true };
    const first = await h.model.provisionEnrollment(input, 1);
    const second = await h.model.provisionEnrollment(input, 1);
    assert.equal(second.revision, first.revision);
    assert.equal(second.studentId, 'S01');
    assert.equal(h.collection('oi33_enrollment').docs.length, 1);
    assert.equal(h.logs.length, 1);
    await assert.rejects(h.model.provisionEnrollment({ ...input, realName: '其他人' }, 1), /不能通过导入覆盖/);
    await assert.rejects(h.model.provisionEnrollment({ ...input, studentId: 'S02' }, 1), /不能通过导入覆盖/);
    await assert.rejects(h.model.provisionEnrollment({ ...input, uid: 11, validUntil: undefined }, 1), /必须指定/);
});

test('lifecycle disable/enable/extension/conversion keep UID, history and existing administrator flags', async () => {
    const h = harness();
    await h.userColl.insertOne({ _id: 10, realname_flag: 2 });
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '教练', accountType: 'temporary',
        contestScopes: temp().contestScopes, validUntil: future() }, 1);
    assert.equal((await h.userColl.findOne({ _id: 10 })).realname_flag, 2);
    await h.model.manageEnrollment(10, 1, 'disable', 1);
    assert.equal((await h.model.getEnrollment(10)).enabled, false);
    await assert.rejects(h.model.manageEnrollment(10, 1, 'enable', 1), /资料已更新/);
    await h.model.manageEnrollment(10, 2, 'enable', 1);
    await assert.rejects(h.model.manageEnrollment(10, 3, 'extend', 1, { validUntil: new Date(1) }));
    await h.model.manageEnrollment(10, 3, 'extend', 1, { validUntil: new Date(Date.now() + 7200000) });
    const converted = await h.model.manageEnrollment(10, 4, 'convert', 1);
    assert.equal(converted._id, 10);
    assert.equal(converted.accountType, 'regular');
    assert.equal(converted.validUntil, undefined);
    assert.deepEqual(converted.contestScopes, []);
    assert.equal(converted.history.length, 5);
});

test('enrollment routes use the public realname URLs and retain profile authorization', async () => {
    const { routes } = await harness().hookMap();
    for (const [name, path] of Object.entries(enrollmentUrls)) {
        const route = routes.find(([key]) => key === name);
        assert.equal(route?.[1], path);
        assert.equal(route[3], 1, 'PRIV_USER_PROFILE is required');
        const legacy = routes.find(([, url]) => url === path.replace('/realname', '/oi33/enrollment'));
        assert.equal(legacy?.[2], route[2], 'Open legacy forms use the same submission handler');
        assert.equal(legacy[3], route[3]);
    }
});

test('old enrollment bookmarks redirect privately, respecting review permissions and recognized filters', async () => {
    const h = harness();
    const self = h.handler('Oi33Enrollment', 'get');
    self.request.path = '/oi33/enrollment';
    await h.api.Oi33EnrollmentHandler.prototype.get.call(self);
    assert.equal(self.response.redirect, '/realname');
    assert.equal(self.headers['Cache-Control'], 'private, no-store');
    const review = h.handler('Oi33EnrollmentReview', 'get', { name: ' 张三 ', status: 'pending', page: '3', uid: '10' });
    review.request.path = '/d/system/oi33/enrollment/review/';
    await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.get.call(review), h.ForbiddenError);
    review.user.privAll = true;
    review.url = (name, { query }) => `/d/system${routeUrl(name)}?${new URLSearchParams(query)}`;
    await h.api.Oi33EnrollmentReviewHandler.prototype.get.call(review);
    const dest = new URL(review.response.redirect, 'https://oj.fixture.invalid');
    assert.equal(dest.pathname, '/d/system/realname/review');
    assert.deepEqual(Object.fromEntries(dest.searchParams), { name: '张三', status: 'unapproved', page: '3' });
    assert.equal(review.headers['Cache-Control'], 'private, no-store');
});

test('HTTP hooks run after authentication and before prepare, rechecking existing sessions on every request', async () => {
    const h = harness(); const hooks = await h.hookMap();
    assert.equal(hooks.hooks['handler/create'], undefined);
    const req = h.handler('ProblemSubmit', 'post', { tid: cid });
    await assert.rejects(hooks.run('handler/before-prepare', req), h.ForbiddenError);
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', accountType: 'temporary', contestScopes: temp().contestScopes, validUntil: future() }, 1);
    await hooks.run('handler/before-prepare', req);
    await h.model.manageEnrollment(10, 1, 'disable', 1);
    await assert.rejects(hooks.run('handler/before-prepare', req), /已停用/);
    await assert.rejects(hooks.run('handler/before-operation', req), /已停用/);
    const core = fs.readFileSync(path.join(root, 'node_modules/@hydrooj/framework/server.ts'), 'utf8');
    assert.ok(core.indexOf("'handler/before-prepare',") < core.indexOf("'log/__prepare', '__prepare'"));
    assert.ok(core.includes("await (this.ctx.parallel as any)('handler/create/http', h)"));
    assert.ok(core.includes("await this.ctx.serial(step, h)"));
});

test('temporary homepage redirects before data loading; forged domain/API/bulk record parameters are denied', async () => {
    const h = harness(); const hooks = await h.hookMap();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', accountType: 'temporary', contestScopes: temp().contestScopes, validUntil: future() }, 1);
    const home = h.handler('Home', 'get');
    assert.equal(await hooks.run('handler/before-prepare', home), 'cleanup');
    assert.equal(home.response.redirect, '/realname');
    await assert.rejects(h.api.enforceEnrollment(h.handler('ProblemSubmit', 'post', { tid: cid, domainId: 'other' })), /不能通过参数/);
    await assert.rejects(h.api.enforceEnrollment(h.handler('Api', 'get', { tid: cid })), h.ForbiddenError);
    await assert.rejects(h.api.enforceEnrollment(h.handler('RecordList', 'get', { tid: cid, all: '1' })), h.ForbiddenError);
    const scoped = h.handler('RecordList', 'get', { tid: cid, uidOrName: 'someone_else' });
    await h.api.enforceEnrollment(scoped);
    assert.equal(scoped.args.uidOrName, '10');
});

test('record details and pretest mapping require current owner and contest scope', async () => {
    const h = harness(); const hooks = await h.hookMap();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', accountType: 'temporary', contestScopes: temp().contestScopes, validUntil: future() }, 1);
    const rid = new FakeObjectId('a123456789abcdef01234567');
    await h.collection('record').insertOne({ _id: rid, domainId: 'system', uid: 10, contest: new FakeObjectId('000000000000000000000000') });
    const record = h.handler('RecordDetail', 'get', { rid: String(rid) });
    await assert.rejects(h.api.enforceEnrollment(record), h.ForbiddenError);
    const submitted = h.handler('ProblemSubmit', 'post', { tid: cid, pretest: true });
    submitted.response.body.rid = rid;
    await hooks.run('handler/after/ProblemSubmit#post', submitted);
    await h.api.enforceEnrollment(record);
    await h.collection('record').updateOne({ _id: rid }, { $set: { uid: 11 } });
    await assert.rejects(h.api.enforceEnrollment(record), h.ForbiddenError);
});

test('WS gates prepare, arbitrary messages, direct updates and subscriptions after revocation', async () => {
    const h = harness();
    const pending = h.handler('RecordMainConnection', 'get', { tid: cid });
    h.api.protectEnrollmentConnection(pending);
    await assert.rejects(pending.prepare(), h.ForbiddenError);
    assert.equal(pending.closed, 4003);
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', accountType: 'temporary', contestScopes: temp().contestScopes, validUntil: future() }, 1);
    await assert.rejects(pending.prepare(), h.ForbiddenError, 'a denied connection cannot revive after approval');
    const socket = h.handler('RecordMainConnection', 'get', { tid: cid, pretest: true });
    let messages = 0; let updates = 0;
    socket.prepare = async () => {};
    socket.message = async () => { messages++; };
    socket.onRecordChange = async () => { updates++; };
    socket.__subscribe = [{ name: 'record/change', target: socket.onRecordChange }];
    h.api.protectEnrollmentConnection(socket);
    await socket.prepare(); await socket.message({ rids: [] });
    assert.equal(messages, 1);
    const allowed = { _id: new FakeObjectId('a123456789abcdef01234567'), domainId: 'system', uid: 10, contest: new FakeObjectId(cid) };
    await socket.onRecordChange({ ...allowed, uid: 11 });
    assert.equal(updates, 0);
    await socket.onRecordChange(allowed);
    assert.equal(updates, 1);
    await h.model.manageEnrollment(10, 1, 'disable', 1);
    await assert.doesNotReject(socket.message({ rids: [] }));
    assert.equal(socket.closed, 4003);
    assert.equal(messages, 1);
    await socket.__subscribe[0].target.call(socket, allowed);
    assert.equal(socket.closed, 4003);
    assert.equal(updates, 1);
});

test('password requirement clears only after the native password operation succeeds with its pre-change lease', async () => {
    for (const outcome of ['sudo', 'wrong-current', 'verify-mismatch', 'success']) {
        const h = harness(); const hooks = await h.hookMap();
        await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
        const security = h.handler('HomeSecurity', 'post', { operation: 'change_password', current: '123456', password: 'new-secret' });
        let nativeCalls = 0;
        security.postChangePassword = async (...args) => {
            nativeCalls++;
            assert.deepEqual(args, ['system', '123456', 'new-secret', 'new-secret']);
            if (outcome === 'wrong-current' || outcome === 'verify-mismatch') throw new Error(outcome);
            security.response.redirect = outcome === 'success' ? '/user_login' : '/user_sudo';
        };
        await hooks.run('handler/before/HomeSecurity#post', security);
        await hooks.run('handler/before/HomeSecurity#post', security);
        const operation = () => security.postChangePassword('system', '123456', 'new-secret', 'new-secret');
        if (outcome === 'wrong-current' || outcome === 'verify-mismatch') await assert.rejects(operation(), new RegExp(outcome));
        else await operation();
        assert.equal(nativeCalls, 1);
        const doc = await h.model.getEnrollment(10);
        assert.equal(doc.requiresPasswordChange, outcome !== 'success');
        assert.equal(doc.revision, outcome === 'success' ? 2 : 1);
        assert.equal(doc.passwordOperation, undefined);
        assert.equal(h.passwordControl.leases.length, 1);
        assert.equal(h.passwordControl.released.length, 1);
        assert.equal(hooks.hooks['handler/after/HomeSecurity#post'], undefined, 'no unfenced generic success hook');
    }
});

test('mandatory password change rejects 123456 and the current password before invoking native writes', async () => {
    for (const [current, password] of [['123456', '123456'], ['old-secret', '123456'], ['old-secret', 'old-secret']]) {
        const h = harness();
        await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
        const security = h.handler('HomeSecurity', 'post', { operation: 'change_password', current, password });
        let nativeCalls = 0;
        security.postChangePassword = async () => { nativeCalls++; security.response.redirect = '/user_login'; };
        h.api.installEnrollmentPasswordChange(security);
        await assert.rejects(security.postChangePassword(), (error) => error instanceof h.ValidationError && error.field === 'password');
        assert.equal(nativeCalls, 0);
        assert.equal((await h.model.getEnrollment(10)).requiresPasswordChange, true);
        assert.equal(h.passwordControl.released.length, 1);
    }
});

test('an old password operation cannot clear a newer reset revision or release its replacement lock', async () => {
    const h = harness();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
    const security = h.handler('HomeSecurity', 'post', { operation: 'change_password', current: '123456', password: 'new-secret' });
    security.postChangePassword = async () => {
        await h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: {
            revision: 2, requiresPasswordChange: true, passwordOperation: { id: 'replacement-reset-lock' },
        } });
        security.response.redirect = '/user_login';
    };
    h.api.installEnrollmentPasswordChange(security);
    await security.postChangePassword();
    const doc = await h.model.getEnrollment(10);
    assert.equal(doc.requiresPasswordChange, true);
    assert.equal(doc.revision, 2);
    assert.equal(doc.passwordOperation.id, 'replacement-reset-lock');
});

test('mandatory change gates HTML, JSON, mutations and sockets while leaving only password/login maintenance', async () => {
    const h = harness();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
    for (const name of ['Home', 'ProblemDetail', 'Oi33Enrollment', 'HomeSettings', 'Api']) {
        const html = h.handler(name, 'get');
        assert.equal(await h.api.enforceEnrollment(html), 'cleanup', name);
        assert.equal(html.response.redirect, '/home_security');
        assert.equal(html.headers['Cache-Control'], 'private, no-store');
        const json = h.handler(name, 'get'); json.request.headers.accept = 'application/json';
        await assert.rejects(h.api.enforceEnrollment(json), h.ForbiddenError);
        await assert.rejects(h.api.enforceEnrollment(h.handler(name, 'post')), h.ForbiddenError);
        await assert.rejects(h.api.enforceEnrollment(h.handler(name), true), h.ForbiddenError);
    }
    for (const operation of ['change_mail', 'link_account', 'delete_token', undefined]) {
        await assert.rejects(h.api.enforceEnrollment(h.handler('HomeSecurity', 'post', { operation })), h.ForbiddenError);
    }
    await h.api.enforceEnrollment(h.handler('HomeSecurity', 'get'));
    await h.api.enforceEnrollment(h.handler('HomeSecurity', 'post', { operation: 'change_password' }));
    for (const name of ['UserLogin', 'UserLogout', 'UserSudo', 'UserTFA', 'UserWebauthn']) {
        await h.api.enforceEnrollment(h.handler(name, 'get'));
    }
});

test('forced security view contains only the change form and does not overwrite native sudo redirects', async () => {
    const h = harness(); const hooks = await h.hookMap();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
    const security = h.handler('HomeSecurity', 'get');
    security.response.template = 'home_security.html'; security.response.body = { sessions: ['PRIVATE SESSION'], authenticators: ['PRIVATE KEY'] };
    await hooks.run('handler/after/HomeSecurity#get', security);
    assert.equal(security.response.template, 'oi33_password_change.html');
    assert.deepEqual(security.response.body, { sudoUid: null });
    assert.equal(security.headers['Cache-Control'], 'private, no-store');
    const sudo = h.handler('HomeSecurity', 'get'); sudo.response.redirect = '/user_sudo'; sudo.response.template = 'home_security.html';
    await hooks.run('handler/after/HomeSecurity#get', sudo);
    assert.equal(sudo.response.template, 'home_security.html');
    assert.equal(sudo.response.redirect, '/user_sudo');
});

test('password-change operation logs redact the current password without changing the native verification arguments', async () => {
    const h = harness(); const hooks = await h.hookMap();
    const req = h.handler('HomeSecurity', 'post', { operation: 'change_password', current: 'PRIVATE-CURRENT-PASSWORD' });
    const logged = { operation: 'change_password', current: req.args.current, domainId: 'system' };
    for (const callback of hooks.hooks['oplog/log'] || []) callback('user', req, logged);
    assert.equal(logged.current, undefined);
    assert.equal(req.args.current, 'PRIVATE-CURRENT-PASSWORD');
    assert.equal(logged.operation, 'change_password');
    assert.equal(logged.domainId, 'system');
});

test('anonymous gateway checks payload credentials instead of trusting its guest handshake identity', async () => {
    const h = harness();
    await h.collection('core_user').insertOne({ _id: 10 });
    await h.collection('session').insertOne({ _id: 'test-session-10', uid: 10, expireAt: future() });
    let accepted = 0;
    const connect = () => {
        const socket = h.handler('WebsocketEventsConnectionManager', 'get', {}, 0);
        socket.prepare = async () => {};
        socket.message = async () => { accepted++; };
        socket.send = () => {};
        h.api.protectEnrollmentConnection(socket);
        return socket;
    };
    let gateway = connect();
    await gateway.prepare();
    const payload = { operation: 'subscribe', credential: 'test-session-10', channels: ['message'] };
    await assert.doesNotReject(gateway.message(payload));
    assert.equal(gateway.closed, 4003);
    assert.equal(accepted, 0);
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', accountType: 'temporary',
        contestScopes: temp().contestScopes, validUntil: future() }, 1);
    gateway = connect();
    await assert.doesNotReject(gateway.message(payload));
    assert.equal(gateway.closed, 4003);
    assert.equal(accepted, 0);
    await h.model.manageEnrollment(10, 1, 'convert', 1);
    await gateway.message(payload);
    assert.equal(accepted, 0, 'policy changes cannot revive a closed gateway');
    gateway = connect();
    await gateway.prepare();
    await gateway.message(payload);
    assert.equal(accepted, 1);
    assert.equal(gateway.user._id, 0, 'must not rewrite the core handshake user');
    await assert.doesNotReject(gateway.message({ ...payload, operation: 'resume' }));
    assert.equal(gateway.closed, 4003);
    assert.equal(accepted, 1);
});

test('dynamic gateway output checks pinned identity, session revocation and enrollment on every send', async () => {
    const h = harness();
    await h.collection('core_user').insertOne({ _id: 10 });
    await h.collection('core_user').insertOne({ _id: 11 });
    await h.collection('session').insertOne({ _id: 'test-session-10', uid: 10, expireAt: future() });
    await h.collection('session').insertOne({ _id: 'test-session-11', uid: 11, expireAt: future() });
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲' }, 1);
    await h.model.provisionEnrollment({ uid: 11, domainId: 'system', realName: '学生乙' }, 1);
    const gateway = h.handler('WebsocketEventsConnectionManager', 'get', {}, 0);
    const sent = [];
    gateway.prepare = async () => {};
    gateway.message = async () => {};
    gateway.send = (data) => { sent.push(data); };
    h.api.protectEnrollmentConnection(gateway);
    await gateway.prepare();
    await gateway.message({ operation: 'subscribe', credential: 'test-session-10', channels: ['message'] });
    await gateway.send({ privateMessage: 'allowed' });
    assert.equal(sent.length, 1);
    await assert.doesNotReject(gateway.message({ operation: 'subscribe', credential: 'test-session-11', channels: ['message'] }));
    assert.equal(gateway.closed, 4003);
    await h.model.manageEnrollment(10, 1, 'disable', 1);
    await gateway.send({ privateMessage: 'must not leave server' });
    assert.equal(sent.length, 1);
    assert.equal(gateway.closed, 4003);
    await h.model.manageEnrollment(10, 2, 'enable', 1);
    h.collection('session').docs = [];
    await gateway.send({ privateMessage: 'revoked session' });
    assert.equal(sent.length, 1);
});

test('gateway bypass is granted only after core secret validation and preserves internal multiplexing', async () => {
    const h = harness();
    const gateway = h.handler('WebsocketEventsConnectionManager', 'get', {}, 10);
    gateway.session = {}; // server-to-server secret authentication does not require a browser session
    await h.model.submitEnrollment(10, 'system', { realName: '未核验' }, 0);
    let sent = 0; let received = 0;
    gateway.prepare = async function () { this.privileged = true; }; // core sets this only after secret verification
    gateway.message = async () => { received++; };
    gateway.send = () => { sent++; };
    h.api.protectEnrollmentConnection(gateway);
    await gateway.prepare();
    await gateway.message({ operation: 'resume', channels: ['message:10', 'message:11'] });
    await gateway.send({ internalTransport: true });
    assert.equal(received, 1);
    assert.equal(sent, 1);
    const forged = h.handler('WebsocketEventsConnectionManager', 'get', {}, 0);
    forged.request.headers = { 'x-hydro-websocket-gateway': 'invalid' };
    forged.prepare = async () => { throw new h.ForbiddenError('Invalid token'); };
    h.api.protectEnrollmentConnection(forged);
    await assert.rejects(forged.prepare(), /Invalid token/);
    const source = fs.readFileSync(path.join(root, 'node_modules/hydrooj/src/handler/connection.ts'), 'utf8');
    assert.ok(source.indexOf("token !== secret") < source.indexOf('this.privileged = true'));
});

test('non-gateway direct send callbacks cannot bypass a disabled account', async () => {
    const h = harness();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲' }, 1);
    const socket = h.handler('AnyPrivateUpdatesConnection', 'get');
    let sent = 0;
    socket.send = () => { sent++; };
    h.api.protectEnrollmentConnection(socket);
    await socket.send({ content: 'allowed' });
    await h.model.manageEnrollment(10, 1, 'disable', 1);
    await socket.send({ content: 'blocked' });
    assert.equal(sent, 1);
    assert.equal(socket.closed, 4003);
});

test('review endpoint rejects ordinary students, cross-domain targets, self-management and active administrators', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'other', { realName: '学生甲' }, 0);
    const req = h.handler('Oi33EnrollmentReview');
    req.user._id = 1;
    await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'approve'), /管理员/);
    req.user.privAll = true;
    const forged = h.handler('Oi33EnrollmentReview', 'get', { domainId: 'my-other-domain' });
    forged.user.role = 'root';
    await assert.rejects(h.api.enforceEnrollment(forged), /管理域与请求参数不一致/);
    const forgedBatch = h.handler('AccountBatchCreate', 'post', { domainId: 'my-other-domain' });
    forgedBatch.user.role = 'root';
    await assert.rejects(h.api.enforceEnrollment(forgedBatch), /管理域与请求参数不一致/);
    for (const name of ['HomeworkEdit', 'HomeworkFiles', 'HomeworkDetail', 'HomeworkFileDownload']) {
        const forgedHomework = h.handler(name, 'post', { domainId: 'my-other-domain' });
        forgedHomework.user.role = 'root';
        await assert.rejects(h.api.enforceEnrollment(forgedHomework), /管理域与请求参数不一致/);
    }
    await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'approve'), /其他域/);
    await h.collection('oi33_enrollment').updateOne({ _id: 10 }, { $set: { domainId: 'system' } });
    req.user._id = 10;
    await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'approve'), /自己的账号/);
    req.user._id = 1;
    await h.collection('core_user').insertOne({ _id: 10, role: 'root' });
    await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'disable'), /撤销管理员/);
});

async function reviewList(h, args = {}, role = 'root') {
    const req = h.handler('Oi33EnrollmentReview', 'get', args, 1);
    req.user.role = role;
    req.user.privAll = role === 'root';
    await h.api.Oi33EnrollmentReviewHandler.prototype.get.call(req);
    return req;
}

async function seedReviewList(h) {
    const items = [
        { _id: 10, status: 'approved', realName: '张三' },
        { _id: 11, status: 'pending', realName: '张小三' },
        { _id: 12, status: 'rejected', realName: '李四' },
        { _id: 13, status: 'approved', realName: 'Alice Smith', enabled: false },
        { _id: 14, status: 'pending', realName: '张三', domainId: 'other' },
    ];
    for (const item of items) await h.collection('oi33_enrollment').insertOne({
        domainId: 'system', enabled: true, accountType: 'regular', revision: 1, ...item,
    });
}

test('review list defaults to all current-domain profiles, ignores old UID filters and remains private', async () => {
    const h = harness();
    await seedReviewList(h);
    const before = copy(h.collection('oi33_enrollment').docs);
    for (const args of [{}, { uid: 10 }, { uid: { $ne: null } }, { status: 'not-a-status' }, { status: ['approved'] }]) {
        const req = await reviewList(h, args);
        assert.equal(req.response.template, 'oi33_enrollment_review.html');
        assert.equal(req.headers['Cache-Control'], 'private, no-store');
        assert.equal(req.response.body.filterStatus, '');
        assert.equal(req.response.body.filterName, '');
        assert.equal(req.response.body.total, 4);
        assert.deepEqual(req.response.body.enrollments.map((entry) => entry._id), [10, 11, 12, 13]);
        assert.ok(!Object.hasOwn(req.response.body, 'filterUid'));
    }
    assert.deepEqual(h.collection('oi33_enrollment').docs, before, 'GET filters cannot change review decisions');
    await assert.rejects(reviewList(h, {}, 'default'), /管理员/);
});

test('review status views distinguish approved from all unapproved and accept legacy bookmarked states', async () => {
    const h = harness();
    await seedReviewList(h);
    const approved = (await reviewList(h, { status: 'approved' })).response.body;
    assert.equal(approved.filterStatus, 'approved');
    assert.deepEqual(approved.enrollments.map((entry) => entry._id), [10, 13]);
    for (const status of ['unapproved', 'pending', 'rejected']) {
        const result = (await reviewList(h, { status })).response.body;
        assert.equal(result.filterStatus, 'unapproved');
        assert.deepEqual(result.enrollments.map((entry) => entry._id), [11, 12]);
        assert.deepEqual(result.enrollments.map((entry) => entry.status), ['pending', 'rejected']);
    }
});

test('review name search uses normalized literal real-name substring, case-insensitively, intersected with status', async () => {
    const h = harness();
    await seedReviewList(h);
    const query = (args) => reviewList(h, args).then((req) => req.response.body);
    assert.deepEqual((await query({ name: ' 张 ' })).enrollments.map((entry) => entry._id), [10, 11]);
    assert.equal((await query({ name: ' 张 ' })).filterName, '张');
    assert.deepEqual((await query({ name: 'aLiCe' })).enrollments.map((entry) => entry._id), [13]);
    assert.deepEqual((await query({ name: '张', status: 'approved' })).enrollments.map((entry) => entry._id), [10]);
    assert.deepEqual((await query({ name: '张', status: 'unapproved' })).enrollments.map((entry) => entry._id), [11]);
    assert.equal((await query({ name: '10' })).total, 0, 'names must not be interpreted as UIDs');
    assert.equal((await query({ name: '   ' })).total, 4);
    assert.equal((await query({ name: '不存在' })).total, 0);
});

test('review name regex metacharacters are escaped and cannot broaden searches or execute queries', async () => {
    const h = harness();
    await seedReviewList(h);
    const literal = 'A.*+?^${}()|[]\\B';
    await h.collection('oi33_enrollment').insertOne({ _id: 20, domainId: 'system', status: 'approved', realName: literal });
    for (const name of ['.*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\', literal]) {
        const req = await reviewList(h, { name });
        assert.deepEqual(req.response.body.enrollments.map((entry) => entry._id), [20], `Literal search: ${name}`);
    }
    for (const name of ['$ne', '<script>', '(a+)+$', '.*|张']) {
        assert.equal((await reviewList(h, { name })).response.body.total, 0);
    }
});

test('review name rejects non-string, control characters and oversized input before querying profiles', async () => {
    const h = harness();
    await seedReviewList(h);
    const collection = h.collection('oi33_enrollment');
    let queries = 0;
    const countDocuments = collection.countDocuments.bind(collection);
    collection.countDocuments = (...args) => { queries++; return countDocuments(...args); };
    for (const name of [['张三'], { $regex: '.*' }, { $ne: '' }, 10, true, 'x'.repeat(81), ' '.repeat(161),
        '张\u0000三', '张\n三', '张\r三', '张\t三', '张\u001f三', '张\u007f三']) {
        await assert.rejects(reviewList(h, { name }), (error) => error instanceof h.ValidationError && error.field === 'name');
    }
    assert.equal(queries, 0);
    const boundary = `${' '.repeat(40)}${'名'.repeat(80)}${' '.repeat(40)}`;
    assert.equal((await reviewList(h, { name: boundary })).response.body.filterName, '名'.repeat(80));
});

test('review pagination is clamped to real results, 30 profiles per page, with a valid empty page', async () => {
    const h = harness();
    const empty = (await reviewList(h, { page: '99999' })).response.body;
    assert.deepEqual([empty.page, empty.pages, empty.total, empty.enrollments.length], [1, 1, 0, 0]);
    for (let uid = 100; uid < 165; uid++) {
        await h.collection('oi33_enrollment').insertOne({ _id: uid, domainId: 'system', status: 'approved', realName: '学生' });
    }
    const first = (await reviewList(h, { status: 'approved', name: '学生' })).response.body;
    assert.deepEqual([first.page, first.pages, first.total, first.enrollments.length], [1, 3, 65, 30]);
    const second = (await reviewList(h, { status: 'approved', name: '学生', page: '2' })).response.body;
    assert.deepEqual([second.page, second.pages, second.total, second.enrollments.length], [2, 3, 65, 30]);
    assert.ok(second.enrollments.every((item) => !first.enrollments.some((entry) => entry._id === item._id)));
    const last = (await reviewList(h, { page: '99999' })).response.body;
    assert.deepEqual([last.page, last.pages, last.total, last.enrollments.length], [3, 3, 65, 5]);
    for (const page of ['0', '-3', 'bad']) assert.equal((await reviewList(h, { page })).response.body.page, 1);
    assert.equal((await reviewList(h, { name: '不存在', page: '2' })).response.body.page, 1);
});

test('review POST preserves the selected status, name and page and records a one-use success notice', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'system', { realName: '张三' }, 0);
    const req = h.handler('Oi33EnrollmentReview', 'post', { returnStatus: 'unapproved', returnName: '张', returnPage: '2' }, 1);
    req.user.privAll = true;
    const urls = [];
    req.url = (...args) => { urls.push(args); return '/realname/review?name=student'; };
    await h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'approve');
    assert.deepEqual(urls, [['oi33_enrollment_review', { query: { status: 'unapproved', name: '张', page: 2 } }]]);
    assert.equal(req.session.oi33EnrollmentNotice.uid, 10);
    assert.equal(req.session.oi33EnrollmentNotice.action, 'approve');
    assert.equal(req.response.redirect, '/realname/review?name=student');
    assert.equal((await h.model.getEnrollment(10)).status, 'approved');
    req.args = {};
    await h.api.Oi33EnrollmentReviewHandler.prototype.get.call(req);
    assert.match(req.response.body.actionNotice, /张三.*UID 10.*审核通过成功/);
    await h.api.Oi33EnrollmentReviewHandler.prototype.get.call(req);
    assert.equal(req.response.body.actionNotice, '', 'Success notice is consumed once');
});

test('account return navigation only accepts bounded local filter values', () => {
    const h = harness();
    assert.deepEqual(h.api.enrollmentReturnQuery({ returnStatus: 'pending', returnName: { $ne: '' }, returnPage: '99999', returnUrl: 'https://evil.invalid' }),
        { status: '', name: '', page: 10000 });
    assert.deepEqual(h.api.enrollmentReturnQuery({ returnStatus: 'approved', returnName: ' 张 ', returnPage: '-8' }),
        { status: 'approved', name: '张', page: 1 });
    assert.equal(h.api.enrollmentReturnQuery({ returnName: '张\n三' }).name, '');
});

test('review GET and every management POST require OJ administrator authority, not coach or domain ownership', async () => {
    const h = harness();
    await h.model.submitEnrollment(10, 'system', { realName: '学生甲' }, 0);
    for (const role of ['default', 'coach', 'root']) {
        const req = h.handler('Oi33EnrollmentReview', 'get', {}, 1); req.user.role = role;
        await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.get.call(req), h.ForbiddenError);
        for (const action of ['approve', 'reject', 'disable', 'enable', 'extend', 'convert', 'reset_password']) {
            await assert.rejects(h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, action), h.ForbiddenError);
        }
        const self = h.handler('Oi33Enrollment', 'get'); self.user.role = role;
        await h.api.Oi33EnrollmentHandler.prototype.get.call(self);
        assert.equal(self.response.body.canManageAccounts, false);
    }
    assert.equal(h.passwordControl.checked.length, 0);
    assert.equal(h.passwordControl.resets.length, 0);
    assert.equal((await h.model.getEnrollment(10)).revision, 1);
    for (const user of [{ privAll: true }, { realname_flag: 2 }, { realname_flag: 3 }]) {
        const req = h.handler('Oi33EnrollmentReview', 'get', {}, 1); Object.assign(req.user, user);
        await h.api.Oi33EnrollmentReviewHandler.prototype.get.call(req);
        assert.equal(req.response.body.enrollments.length, 1);
    }
});

test('review GET builds reset controls from current-page service checks, never from client-supplied permissions', async () => {
    const h = harness(); await seedReviewList(h); h.passwordControl.allowed = [10, 12];
    const req = await reviewList(h, { passwordResetAllowedUids: [11, 13], resetAllowed: true });
    assert.deepEqual(req.response.body.passwordResetAllowedUids, [10, 12]);
    assert.deepEqual(h.passwordControl.checked.map((args) => args.slice(0, 2)), [['system', 10], ['system', 11], ['system', 12], ['system', 13]]);
    assert.ok(h.passwordControl.checked.every((args) => args[2] === req.user));
    assert.equal(h.passwordControl.resets.length, 0);
});

test('review password reset requires fresh administrator sudo and passes only server domain, UID and revision to service', async () => {
    const h = harness(); await h.model.submitEnrollment(10, 'system', { realName: '学生甲' }, 0);
    const req = h.handler('Oi33EnrollmentReview', 'post', { password: 'attacker-chosen', domainId: 'system' }, 1);
    req.user.privAll = true;
    req.resetPassword = h.api.Oi33EnrollmentReviewHandler.prototype.resetPassword;
    const limits = []; req.limitRate = async (...args) => limits.push(args);
    assert.equal(await h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'reset_password'), 'cleanup');
    assert.equal(req.response.redirect, '/user_sudo');
    assert.equal(h.passwordControl.resets.length, 0);
    req.session.sudo = Date.now() - 3600001;
    await h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'reset_password');
    assert.equal(h.passwordControl.resets.length, 0);
    req.session.sudo = Date.now();
    await h.api.Oi33EnrollmentReviewHandler.prototype.post.call(req, 'system', 10, 1, 'reset_password');
    assert.equal(h.passwordControl.resets.length, 1);
    assert.deepEqual(h.passwordControl.resets[0], ['system', 10, 1, req.user]);
    assert.deepEqual(limits, [['oi33_reset_student_password', 3600, 60, '{{user}}']]);
    assert.equal(req.response.redirect, '/realname/review');
    assert.equal(req.headers['Cache-Control'], 'private, no-store');
    assert.equal((await h.model.getEnrollment(10)).revision, 1, 'controller delegates resets instead of silently changing identity');
});

test('successful password login redirects forced students directly to change form but grants no sudo to OAuth, GET or staff', async () => {
    for (const [name, method, args, role, expectSudo] of [
        ['UserLogin', 'post', { password: '123456' }, 'default', true],
        ['UserLogin', 'get', { password: '123456' }, 'default', false],
        ['UserLogin', 'post', {}, 'default', false],
        ['OauthCallback', 'post', {}, 'default', false],
        ['UserLogin', 'post', { password: '123456' }, 'coach', false],
    ]) {
        const h = harness(); const hooks = await h.hookMap();
        await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
        const req = h.handler(name, method, args); req.response.redirect = '/';
        req.context.HydroContext.user.role = role;
        h.passwordControl.ordinary = role === 'default';
        await hooks.run(`handler/after/${name}`, req);
        assert.equal(req.response.redirect, '/home_security');
        assert.equal(!!req.session.sudo, expectSudo, `${name}/${method}/${role}`);
    }
});

test('fresh-login sudo requires the authoritative ordinary-student check even when the current domain role looks normal', async () => {
    const h = harness(); const hooks = await h.hookMap();
    await h.model.provisionEnrollment({ uid: 10, domainId: 'system', realName: '学生甲', requiresPasswordChange: true }, 1);
    const req = h.handler('UserLogin', 'post', { password: '123456' });
    req.response.redirect = '/'; req.context.HydroContext.user.role = 'default';
    h.passwordControl.ordinary = false; // Service rejects extra global privileges and staff memberships in any domain.
    await hooks.run('handler/after/UserLogin', req);
    assert.equal(req.response.redirect, '/home_security');
    assert.equal(req.session.sudo, undefined);
    assert.deepEqual(h.passwordControl.studentChecks, [['system', 10]]);
});

test('private profile uses no-store and legacy request model cannot modify realname fields', async () => {
    const h = harness();
    const self = h.handler('Oi33Enrollment', 'get');
    await h.api.Oi33EnrollmentHandler.prototype.get.call(self);
    assert.equal(self.headers['Cache-Control'], 'private, no-store');
    const old = loadTs('model/request.ts', { hydrooj: { db: { collection: h.collection }, ObjectId: FakeObjectId },
        './log': { addLog: async () => {}, logColl: h.collection('oi33_log') }, './user': { userColl: h.userColl }, './cat-map': { removeCatMapPlayer: async () => {} } });
    await assert.rejects(old.applyRequestPayload(10, { realname_flag: 3, realname_name: 'fake' }), /独立 enrollment/);
    await assert.rejects(old.submitRequest(10, 'realname', 10, { realname_flag: 2 }), /\/realname\b/);
    assert.equal(h.userColl.docs.length, 0);
});

test('templates render empty, pending, rejected, approved, temporary and review states with escaping', () => {
    class Loader extends nunjucks.Loader {
        getSource(name) {
            return { src: name === 'layout/basic.html' ? '{% block content %}{% endblock %}' : fs.readFileSync(path.join(root, 'templates', name), 'utf8'), path: name };
        }
    }
    const env = new nunjucks.Environment(new Loader(), { autoescape: true });
    env.addGlobal('url', routeUrl);
    env.addGlobal('datetimeSpan', (date) => `<span class="time relative" data-timestamp="${new Date(date).getTime() / 1000}">2026-09-08</span>`);
    const context = { handler: { csrfToken: 'csrf-token' }, legacyVerified: false, isAdmin: false };
    const retiredId = /学号|名册编号|studentId|S-private/;
    const technicalNotes = /DeepSeek|自动审核|自动姓名审核|姓名合理性|证件核验|身份真伪|RAW-AI/i;
    const empty = env.render('oi33_enrollment.html', context);
    assert.ok(empty.includes('name="csrfToken"'));
    assert.ok(empty.includes('name="realName" required'));
    assert.ok(!empty.includes('name="realname_flag"'));
    for (const [field, label] of [['realName', '真实姓名'], ['school', '学校'], ['requestedGroups', '申请班型']]) {
        assert.ok(empty.includes(`name="${field}"`));
        assert.ok(empty.includes(label));
    }
    assert.doesNotMatch(empty, retiredId);
    assert.doesNotMatch(empty, technicalNotes);
    for (const [status, title] of [['pending', '等待实名审核'], ['rejected', '需要补充资料'], ['approved', '已完成实名认证']]) {
        const enrollment = { ...temp(), accountType: 'regular', status, realName: '<script>bad</script>', studentId: 'S-private',
            requestedGroups: ['班型'], revision: 1 };
        const html = env.render('oi33_enrollment.html', { ...context, enrollment });
        assert.ok(!html.includes('<script>bad</script>'));
        assert.ok(html.includes('&lt;script&gt;bad&lt;/script&gt;'));
        assert.ok(html.includes(title));
        assert.doesNotMatch(html, retiredId);
        assert.doesNotMatch(html, technicalNotes);
    }
    const temporary = env.render('oi33_enrollment.html', { ...context, enrollment: { ...temp(), realName: '学生甲', studentId: 'S-private', revision: 1 } });
    assert.doesNotMatch(temporary, retiredId);
    assert.ok(temporary.includes('进入比赛 1'));
    assert.ok(temporary.includes('<span class="time relative"'));
    assert.ok(!temporary.includes('&lt;span class='));
    const review = env.render('oi33_enrollment_review.html', { ...context, enrollments: [{ ...temp(), _id: 10, realName: '学生甲', revision: 1, history: [] }], page: 1, pages: 2, total: 1 });
    assert.ok(review.includes('转为日常账号'));
    assert.ok(review.includes('下一页'));
    assert.ok(review.includes('<span class="time relative"'));
    const base = { _id: 10, accountType: 'regular', enabled: true, status: 'approved', realName: '张三',
        studentId: 'S-private',
        reviewedBy: 0, revision: 2, history: [{ revision: 2, action: 'auto_approved', operator: 0, at: new Date() }],
        autoReview: { decision: 'pass', reason: 'RAW-AI-PRIVATE-REASON', model: 'RAW-AI-MODEL', revision: 1 } };
    const autoPage = env.render('oi33_enrollment.html', { ...context, enrollment: base });
    assert.ok(autoPage.includes('已完成实名认证'));
    assert.doesNotMatch(autoPage, technicalNotes);
    assert.doesNotMatch(autoPage, retiredId);
    const autoAdmin = env.render('oi33_enrollment_review.html', { ...context, enrollments: [base], page: 1, pages: 1, total: 1 });
    assert.doesNotMatch(autoAdmin, retiredId);
    assert.ok(autoAdmin.includes('审核来源：DeepSeek 自动姓名审核通过'));
    assert.ok(autoAdmin.includes('系统'));
    assert.ok(!autoAdmin.includes('操作人 UID 0'));
    for (const html of [autoPage, autoAdmin]) assert.ok(!html.includes('RAW-AI'));
    const manual = { ...base, reviewedBy: 1 };
    const manualAdmin = env.render('oi33_enrollment_review.html', { ...context, enrollments: [manual], page: 1, pages: 1, total: 1 });
    assert.ok(manualAdmin.includes('审核来源：人工处理'));
    assert.ok(!manualAdmin.includes('审核来源：DeepSeek'));
    for (const reason of ['needs_review', 'name_format', 'configuration', 'disabled', 'unavailable', 'invalid_response', 'rate_limit', 'staff', 'RAW-AI-REASON']) {
        const pending = { ...base, status: 'pending', reviewedBy: undefined, autoReview: { decision: 'review', reason, model: 'RAW-AI-MODEL' } };
        const self = env.render('oi33_enrollment.html', { ...context, enrollment: pending });
        const admin = env.render('oi33_enrollment_review.html', { ...context, enrollments: [pending], page: 1, pages: 1, total: 1 });
        assert.ok(self.includes('申请已提交，正在等待审核。如需更正，可修改后重新提交。'));
        assert.doesNotMatch(self, technicalNotes);
        assert.doesNotMatch(self, retiredId);
        assert.doesNotMatch(admin, retiredId);
        assert.ok(admin.includes('自动审核转人工'));
        assert.ok(!admin.includes('RAW-AI'));
        assert.ok(!self.includes('已完成实名认证'));
    }
});
