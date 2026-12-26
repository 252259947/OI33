/* Run under Linux/WSL with the installed Hydro runtime, never a live database.
 * Example: node tests/live/hydro-smoke.cjs
 * Requires NODE_PATH to resolve the installed Hydro runtime's mongodb package.
 * Ports 27019 and 8899 must be unused. All users/passwords/data are synthetic.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { MongoClient, ObjectId } = require('mongodb');
const { checkLearningUx } = require('./learning-ux-checks.cjs');
const { checkEditorSettings, checkChallengeSettings } = require('./editor-settings-checks.cjs');
const { checkAccountUsername } = require('./account-username-checks.cjs');
const { checkPublicStudentIdentity } = require('./public-student-identity-checks.cjs');
const { checkStudentScoreboardIdentity } = require('./scoreboard-student-identity-checks.cjs');
const { checkArticleUx } = require('./article-ux-checks.cjs');

const root = path.resolve(__dirname, '../..');
const globalModules = process.env.OI33_QA_GLOBAL_MODULES || '/usr/local/share/.config/yarn/global/node_modules';
const node = process.env.OI33_QA_NODE || '/root/.nix-profile/bin/node';
const mongod = process.env.OI33_QA_MONGOD || '/root/.nix-profile/bin/mongod';
const base = 'http://127.0.0.1:8899';
const port = 27019;
const password = 'FixtureOnly!2026-NoRealAccount';
const secrets = [password];
const run = `oi33-qa-${Date.now()}-${process.pid}`;
const report = { run, tests: [], isolated: { mongoPort: port, httpPort: 8899 }, ok: false };
let fixture;
let profile;
let hydroProcess;
let mongoProcess;
let client;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (name, value) => fs.writeFileSync(name, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
function check(name, condition, detail = '') {
  report.tests.push({ name, passed: !!condition, detail });
  assert.ok(condition, `${name}: ${detail}`);
  console.log(`PASS ${name}`);
}
function listeningSockets() {
  return execFileSync('ss', ['-ltnp'], { encoding: 'utf8' }).split('\n')
    .filter((line) => /:(8888|27017|8899|27019)\s/.test(line))
    .map((line) => line.trim().replace(/\s+/g, ' ')).sort();
}
const existingSockets = () => listeningSockets().filter((line) => /:(8888|27017)\s/.test(line));
report.isolated.existingServicesBefore = existingSockets();
async function ensureFree(port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Refusing to touch occupied fixture port ${port}`)));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}
async function waitFor(predicate, label, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await predicate()) return; } catch {}
    await delay(250);
  }
  throw new Error(`Timeout: ${label}`);
}
function session() {
  const cookies = new Map();
  return async function request(route, form, options = {}) {
    const response = await fetch(`${base}${route}`, {
      method: form ? 'POST' : 'GET', redirect: 'manual',
      headers: { Accept: options.html ? 'text/html' : 'application/json', Referer: options.referer || `${base}${route}`, Origin: base,
        Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(form ? { 'Content-Type': options.json ? 'application/json' : 'application/x-www-form-urlencoded' } : {}),
        ...(options.headers || {}),
      },
      body: form ? (options.json ? JSON.stringify(form) : new URLSearchParams(form)) : undefined,
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
    return { status: response.status, body, location: response.headers.get('location'), cache: response.headers.get('cache-control'), vary: response.headers.get('vary') };
  };
}
// With Hydro's actual guest privileges, protected routes redirect to login.
// Its JSON transport returns HTTP 200 with only the local login URL.
function guestLoginOnly(result, route) {
  if (result.status !== 200 || Object.keys(result.body || {}).join() !== 'url') return false;
  const target = new URL(result.body.url, base);
  return target.origin === base && target.pathname === '/login' && target.searchParams.get('redirect') === route;
}
async function login(request, uname, pwd = password) {
  await request('/login');
  const result = await request('/login', { uname, password: pwd, rememberme: 'false' });
  check(`login ${uname}`, result.status < 400, JSON.stringify(result.body));
}
async function checkHomepage(request, label, expectHomework = false) {
  const result = await request('/', null, { html: true });
  const html = result.body.raw || '';
  check(`real repository homepage HTML renders ${label}`, result.status === 200,
    `status ${result.status}; ${result.status === 200 ? '' : html.slice(-5000)}`);
  check(`repository main and navbar overrides are used ${label}`,
    html.includes('oi33-home__hero') && html.includes('oi33-nav__main'));
  check(`legacy hitokoto configuration renders no quote card or request container ${label}`,
    !/name=["']hitokoto["']|<h[1-6][^>]*>\s*(?:Hitokoto|一言)\s*<\/h[1-6]>/i.test(html));
  check(`homework section appears exactly once ${label}`,
    (html.match(/id="oi33-homework-title"/g) || []).length === 1);
  check(`homework ${expectHomework ? 'content' : 'empty state'} renders ${label}`,
    html.includes(expectHomework ? 'QA homework' : '暂无可查看的作业'));
}
async function checkHomepageFortune(request, label, verified) {
  const result = await request('/', null, { html: true });
  const html = result.body.raw || '';
  check(`real checkin homepage section renders ${label}`, result.status === 200
    && /Daily Fortune|今日运势/.test(html), `status ${result.status}`);
  check(`real checkin homepage ${verified ? 'offers draw immediately' : 'requires approval'} ${label}`,
    verified ? html.includes('action="/oi33/checkin"') && !/Verify realname to draw|完成实名认证后可抽取/.test(html)
      : !html.includes('action="/oi33/checkin"') && /Verify realname to draw|完成实名认证后可抽取/.test(html));
}
async function checkPersonalFiles(db, actors) {
  const { student, coach, admin, noFileCoach } = actors;
  const beforeUsers = await db.collection('user').find({ _id: { $in: [2, 3, 4, 9] } })
    .project({ _id: 1, _files: 1 }).sort({ _id: 1 }).toArray();
  const beforeStorage = await db.collection('storage').countDocuments();
  for (const [actor, label, allowed] of [[student, 'student', false], [coach, 'coach', true], [admin, 'administrator', true]]) {
    const result = await actor('/file', null, { html: true });
    const html = result.body.raw || '';
    check(`real personal file page renders ${label}`, result.status === 200, `status ${result.status}`);
    check(`real personal file page upload capability matches ${label}`, allowed
      ? html.includes('name="upload_file"') && !html.includes('oi33-personal-upload-disabled')
      : html.includes('oi33-personal-upload-disabled') && html.includes('title="没有权限"')
        && /<button[^>]*\sdisabled\s[^>]*aria-disabled="true"/.test(html) && !html.includes('name="upload_file"'));
    check(`personal file page is private no-store ${label}`, /no-store/.test(result.cache));
  }
  // No multipart payload or actual file is sent. For an authorized teacher,
  // native ValidationError(file) proves the request reached core validation;
  // students must be denied by our guard before that operation can run.
  for (const operation of ['upload_file', 'uploadFile']) {
    const result = await student('/file', { operation, filename: 'qa-not-uploaded.txt', role: 'coach', uid: '' });
    check(`student cannot POST personal upload with operation ${operation}`, result.status === 403
      && result.body.error?.name === 'ForbiddenError' && JSON.stringify(result.body.error).includes('没有权限'),
    JSON.stringify(result.body.error));
  }
  for (const [actor, label] of [[coach, 'coach'], [admin, 'administrator']]) {
    const result = await actor('/file', { operation: 'upload_file', filename: 'qa-not-uploaded.txt' });
    check(`${label} upload reaches native missing-file validation without writing`, result.status === 403
      && result.body.error?.name === 'ValidationError' && result.body.error.params?.length === 1
      && result.body.error.params[0] === 'file',
    JSON.stringify(result.body.error));
  }
  let result = await noFileCoach('/file', { operation: 'upload_file', filename: 'qa-not-uploaded.txt' });
  check('teaching role does not grant missing native personal-upload privilege', result.status === 403
    && result.body.error?.name === 'ForbiddenError', JSON.stringify(result.body.error));
  // UID 4 really is a coach in the separate synthetic domain, but remains a
  // student in system. A role loaded from a query/body domain cannot be borrowed.
  for (const [route, form] of [
    ['/file?domainId=qa_upload_other', { operation: 'upload_file', filename: 'qa-not-uploaded.txt' }],
    ['/file', { operation: 'upload_file', filename: 'qa-not-uploaded.txt', domainId: 'qa_upload_other' }],
  ]) {
    result = await student(route, form);
    check(`student cannot borrow another domain coach role through ${route.includes('?') ? 'query' : 'body'}`, result.status === 403
      && result.body.error?.name === 'ForbiddenError', JSON.stringify(result.body.error));
  }
  const afterUsers = await db.collection('user').find({ _id: { $in: [2, 3, 4, 9] } })
    .project({ _id: 1, _files: 1 }).sort({ _id: 1 }).toArray();
  check('personal upload denial/native validation leave all fixture personal files unchanged',
    JSON.stringify(beforeUsers) === JSON.stringify(afterUsers) && beforeStorage === await db.collection('storage').countDocuments());
}
function attribute(tag, name) {
  return tag.match(new RegExp(`\\b${name}="([^"]*)"`, 'i'))?.[1];
}
function inputTag(html, name) {
  return (html.match(/<input\b[^>]*>/gi) || []).find((tag) => attribute(tag, 'name') === name) || '';
}
function dateText(value) {
  return String(value).split('-').map((part) => part.padStart(2, '0')).join('-');
}
function dateInZone(timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
async function homeworkDefaults(request, label, timeZone) {
  const before = dateInZone(timeZone);
  const result = await request('/homework/create', null, { html: true });
  const after = dateInZone(timeZone);
  const html = result.body.raw || '';
  check(`real create homework HTML renders for ${label}`, result.status === 200 && html.includes('<html'), `status ${result.status}`);
  const fields = Object.fromEntries(['beginAtDate', 'beginAtTime', 'penaltySinceDate', 'penaltySinceTime']
    .map((name) => [name, attribute(inputTag(html, name), 'value')]));
  check(`homework defaults start today at midnight in ${timeZone}`,
    [before, after].includes(dateText(fields.beginAtDate)) && /^0?0:00$/.test(fields.beginAtTime), JSON.stringify(fields));
  check(`homework default deadline is 2100-01-01 midnight for ${label}`,
    dateText(fields.penaltySinceDate) === '2100-01-01' && /^0?0:00$/.test(fields.penaltySinceTime), JSON.stringify(fields));
  const controls = html.match(/<(?:input|select|textarea)\b[^>]*>/gi) || [];
  check(`homework editor hides extension penalty and language controls for ${label}`,
    !controls.some((tag) => ['extensionDays', 'penaltyRules', 'langs'].includes(attribute(tag, 'name'))
      && attribute(tag, 'type') !== 'hidden'));
  check(`homework editor permits an empty problem list for ${label}`,
    !!inputTag(html, 'pids') && !/\srequired(?:\s|=|>)/i.test(inputTag(html, 'pids')));
  return fields;
}
async function checkEmptyHomeworkLifecycle(db, coach, student, defaults, pid) {
  const query = (tid) => ({ domainId: 'system', docType: 30, docId: new ObjectId(tid) });
  const load = (tid) => db.collection('document').findOne(query(tid));
  const rosterFor = (tid) => db.collection('oi33_education_roster').findOne({ domainId: 'system', tid: new ObjectId(tid) });
  const assertEmpty = (label, doc) => check(label,
    doc?.content === '' && Array.isArray(doc.pids) && doc.pids.length === 0);
  const assertNormalized = (label, doc) => check(label,
    !!doc && +doc.endAt === +doc.penaltySince && Object.keys(doc.penaltyRules || {}).length === 0
      && !doc.langs?.length);
  // Use the actual form defaults, not hand-written fallback dates. These are
  // deliberate stale/forged advanced values which the simplified form ignores.
  const form = { operation: 'update', ...defaults, rated: 'false', classNames: '基础班,提高班',
    extensionDays: '9', penaltyRules: '1: 0.25', langs: 'fixture-language-that-does-not-exist' };
  const ids = [];
  for (const [label, optional] of [['empty strings', { content: '', pids: '' }], ['omitted fields', {}]]) {
    const title = `QA empty homework ${label}`;
    const result = await coach('/homework/create', { ...form, title, ...optional });
    check(`coach creates homework with ${label} over real core route`, result.status < 400 && !!result.body.tid, JSON.stringify(result.body));
    const tid = String(result.body.tid);
    ids.push(tid);
    const doc = await load(tid);
    assertEmpty(`homework with ${label} persists exact empty content and problem array`, doc);
    assertNormalized(`homework with ${label} persists no extension penalty or language restriction`, doc);
    check(`homework with ${label} deadline respects coach timezone`,
      doc.penaltySince.toISOString() === '2100-01-01T10:00:00.000Z', doc.penaltySince.toISOString());
    const roster = await rosterFor(tid);
    check(`empty homework with ${label} still snapshots all assigned students`,
      roster?.entries.length === 3 && [4, 5, 6].every((uid) => roster.entries.some((entry) => entry.uid === uid)));
    const progress = await coach(`/oi33/education/homework/${tid}`);
    check(`empty homework with ${label} keeps all assigned students visible as not started`,
      progress.status === 200 && progress.body.summary?.total === 3 && progress.body.summary?.notStarted === 3
        && progress.body.summary?.complete === 0, JSON.stringify(progress.body.summary));
    for (const [actor, role] of [[coach, 'coach'], [student, 'student']]) {
      const detail = await actor(`/homework/${tid}`, null, { html: true });
      const html = detail.body.raw || '';
      check(`empty homework detail renders without introduction for ${role} (${label})`,
        detail.status === 200 && !html.includes('data-homework-introduction'), `status ${detail.status}`);
      check(`empty homework has friendly problem state for ${role} (${label})`,
        html.includes('oi33-homework-empty') && html.includes('题目待补充'));
      check(`homework sidebar has no extension row for ${role} (${label})`,
        !/<dt>\s*(?:Can be Extended For|允许延期|可以延期)[^<]*<\/dt>/i.test(html));
    }
  }
  const tid = ids[0];
  const snapshot = JSON.stringify(await rosterFor(tid));
  const edit = await coach(`/homework/${tid}/edit`, null, { html: true });
  check('existing homework editor preserves dates instead of applying new-create defaults', edit.status === 200
    && dateText(attribute(inputTag(edit.body.raw || '', 'beginAtDate'), 'value')) === dateText(defaults.beginAtDate)
    && dateText(attribute(inputTag(edit.body.raw || '', 'penaltySinceDate'), 'value')) === dateText(defaults.penaltySinceDate));
  let result = await coach(`/homework/${tid}/edit`, { ...form, title: 'QA empty homework now populated', content: 'QA added introduction', pids: String(pid) });
  check('coach can add a problem and introduction to an empty homework', result.status < 400, JSON.stringify(result.body));
  let doc = await load(tid);
  check('editing empty homework persists its added problem and introduction',
    doc.content === 'QA added introduction' && doc.pids.length === 1 && doc.pids[0] === pid);
  assertNormalized('editing populated homework still ignores extension penalty and language restriction', doc);
  check('adding a problem does not overwrite the published roster', JSON.stringify(await rosterFor(tid)) === snapshot);
  const detail = await coach(`/homework/${tid}`, null, { html: true });
  check('populated homework detail shows the added introduction and problem', detail.status === 200
    && (detail.body.raw || '').includes('QA added introduction') && (detail.body.raw || '').includes('QA problem'));
  for (const [label, optional] of [['empty strings', { content: '', pids: '' }], ['omitted fields', {}]]) {
    result = await coach(`/homework/${tid}/edit`, { ...form, title: `QA cleared homework ${label}`, ...optional });
    check(`coach can save an existing homework with ${label}`, result.status < 400, JSON.stringify(result.body));
    doc = await load(tid);
    assertEmpty(`editing with ${label} persists exact empty values`, doc);
    check(`editing with ${label} does not overwrite the published roster`, JSON.stringify(await rosterFor(tid)) === snapshot);
  }
  const savedDoc = JSON.stringify(await load(tid));
  const beforeCount = await db.collection('document').countDocuments({ domainId: 'system', docType: 30, rule: 'homework' });
  for (const [label, data] of [['missing title', { title: '' }], ['missing classes', { title: 'QA invalid no class', classNames: '' }]]) {
    result = await coach('/homework/create', { ...form, ...data });
    check(`empty homework still rejects ${label}`, result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  }
  check('invalid empty-homework creates leave no partial homework documents',
    await db.collection('document').countDocuments({ domainId: 'system', docType: 30, rule: 'homework' }) === beforeCount);
  for (const route of ['/homework/create', `/homework/${tid}/edit`]) {
    result = await student(route, null, { html: true });
    check(`student cannot open simplified editor ${route}`, result.status >= 400 && result.status < 500);
    result = await student(route, { ...form, title: 'QA forbidden empty update', content: '', pids: '' });
    check(`empty-field adapter preserves student write denial ${route}`, result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  }
  check('denied student updates do not change homework or roster',
    JSON.stringify(await load(tid)) === savedDoc && JSON.stringify(await rosterFor(tid)) === snapshot
      && await db.collection('document').countDocuments({ domainId: 'system', docType: 30, rule: 'homework' }) === beforeCount);
  for (const [actor, role] of [[coach, 'coach'], [student, 'student']]) {
    const result = await actor('/homework', null, { html: true });
    const html = result.body.raw || '';
    check(`real homework list uses the card-list template for ${role}`, result.status === 200
      && /<ol\b[^>]*class="[^"]*\boi33-homework-list\b/.test(html), `status ${result.status}`);
    const cards = [...html.matchAll(/<a\b(?=[^>]*class="[^"]*\boi33-homework-card\b)[^>]*>[\s\S]*?<\/a>/g)]
      .map(([card]) => card);
    check(`real homework list has one whole-card link for each empty homework for ${role}`,
      ids.every((id) => cards.filter((card) => attribute(card, 'href') === `/homework/${id}`).length === 1));
    check(`homework cards contain titles and metadata without nested interactive links for ${role}`,
      cards.length >= 3 && cards.every((card) => /<h2\b/.test(card) && card.includes('oi33-homework-card__meta')
        && (card.match(/<a\b/g) || []).length === 1 && !/<button\b/.test(card)));
  }
  return ids;
}
async function checkHomeworkAccess(db, actors, fixtureData) {
  const { coach, otherCoach, student, applicant, outsider, powerfulStudent } = actors;
  const originalStart = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const originalEnd = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const form = { operation: 'update', title: 'QA access homework', content: '', pids: String(fixtureData.pid),
    beginAtDate: originalStart, beginAtTime: '00:00', penaltySinceDate: originalEnd, penaltySinceTime: '23:59',
    rated: 'false', classNames: '基础班,提高班' };
  let result = await coach('/homework/create', form);
  check('access fixture creates a real scoped homework', result.status < 400 && !!result.body.tid);
  const tid = String(result.body.tid);
  const status = (uid, id = tid) => db.collection('document.status').findOne({ domainId: 'system', docType: 30, docId: new ObjectId(id), uid });
  const rosterFor = (id = tid) => db.collection('oi33_education_roster').findOne({ domainId: 'system', tid: new ObjectId(id) });
  const originalRoster = JSON.stringify(await rosterFor());
  const problemUrl = `/p/${fixtureData.pid}?tid=${tid}`;
  const submitUrl = `/p/${fixtureData.pid}/submit?tid=${tid}`;
  const submission = { lang: fixtureData.lang, code: 'int main() { return 0; }', pretest: 'false' };
  result = await student('/homework');
  check('student list exposes only their own class filter options', result.status === 200
    && JSON.stringify([...result.body.groups].sort()) === JSON.stringify(['基础班', '提高班'].sort()), JSON.stringify(result.body.groups));
  result = await student('/homework?group=' + encodeURIComponent('仅教师可见班'));
  check('student cannot forge another class filter', result.status >= 400 && result.status < 500);
  result = await student('/oi33/education/tasks', null, { html: true });
  check('legacy my-homework entry leads to the same current-class list', result.status < 400 && !!result.location
    && new URL(result.location, base).pathname === '/homework', `status ${result.status}; location ${result.location}`);
  for (const actor of [powerfulStudent, outsider]) {
    if (actor === outsider) await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,6', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
    result = await actor('/homework');
    check(`student without target classes cannot list homework (${actor === outsider ? 'ordinary' : 'legacy elevated permissions'})`,
      result.status === 200 && !result.body.tdocs.some((doc) => String(doc.docId) === tid));
    for (const route of [`/homework/${tid}`, problemUrl, submitUrl]) {
      result = await actor(route);
      check(`unassigned student cannot open ${route} (${actor === outsider ? 'ordinary' : 'elevated'})`, result.status >= 400 && result.status < 500);
    }
    result = await actor(submitUrl, submission);
    check(`unassigned student cannot submit homework (${actor === outsider ? 'ordinary' : 'elevated'})`, result.status >= 400 && result.status < 500);
  }
  await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,5,6', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
  result = await otherCoach('/homework');
  check('coach without any class membership sees all homework and filters', result.status === 200
    && result.body.tdocs.some((doc) => String(doc.docId) === tid) && result.body.groups.includes('仅教师可见班'));
  for (const route of [`/homework/${tid}`, problemUrl]) {
    result = await otherCoach(route);
    check(`coach without class membership can preview ${route}`, result.status === 200, JSON.stringify(result.body.error));
  }
  result = await otherCoach(`/p/${fixtureData.pid}/file/qa-note.txt?tid=${tid}`);
  check('teacher can read a homework statement attachment without claiming', result.status < 400, JSON.stringify(result.body.error));
  result = await otherCoach(`/p/${fixtureData.pid}/file/qa-note.txt?tid=${tid}&type=testdata`);
  check('teacher statement preview proxy does not grant testdata-reading permission', result.status === 403);
  check('teacher previews do not create a student participation record', !await status(7));
  result = await otherCoach(`/homework/${tid}/edit`);
  check('teacher preview access does not grant editing another teacher homework', result.status >= 400 && result.status < 500);
  result = await otherCoach(`/p/${fixtureData.pid}?tid=${fixtureData.otherTid}`);
  check('homework access proxy does not bypass an unrelated contest class restriction', result.status >= 400 && result.status < 500);
  result = await otherCoach(`/contest?tid=${tid}`);
  check('forged homework tid on contest list cannot reveal a class-restricted contest', result.status === 200
    && !result.body.tdocs.some((doc) => String(doc.docId) === fixtureData.otherTid));
  check('direct problem test starts without any enrollment in this homework', !await status(6));
  result = await applicant(problemUrl);
  check('current class student opens a problem without visiting homework or claiming first', result.status === 200, JSON.stringify(result.body.error));
  let participant = await status(6);
  check('direct problem access persistently initializes attendance and startAt', participant?.attend === 1 && participant.startAt instanceof Date);
  const automaticDetail = await applicant(`/homework/${tid}`, null, { html: true });
  check('automatically assigned homework shows no manual claim control', automaticDetail.status === 200
    && !/<input\b[^>]*name="operation"[^>]*value="attend"/.test(automaticDetail.body.raw || ''));
  const firstStart = +participant.startAt;
  const totalBeforeRepeat = (await db.collection('document').findOne({ domainId: 'system', docType: 30, docId: new ObjectId(tid) })).attend;
  await Promise.all([applicant(problemUrl), applicant(problemUrl)]);
  participant = await status(6);
  check('repeat/concurrent access keeps startAt and participation count stable', +participant.startAt === firstStart
    && (await db.collection('document').findOne({ domainId: 'system', docType: 30, docId: new ObjectId(tid) })).attend === totalBeforeRepeat);
  check('direct submission test starts without claiming the homework', !await status(5));
  result = await outsider(submitUrl, submission);
  check('current class student can submit directly without claiming first', result.status < 400 && !!result.body.rid, JSON.stringify(result.body));
  const record = await db.collection('record').findOne({ _id: new ObjectId(result.body.rid) });
  check('direct submission remains bound to the actual homework and problem', record?.uid === 5
    && String(record.contest) === tid && record.pid === fixtureData.pid && (await status(5))?.attend === 1);
  await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,6', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
  for (const [route, data] of [[`/homework/${tid}`, null], [problemUrl, null], [submitUrl, submission]]) {
    result = await outsider(route, data);
    check(`transferred-out student loses access despite existing attendance ${route}`, result.status >= 400 && result.status < 500);
  }
  check('transfer-out preserves historical participation and submission', !!await status(5)
    && !!await db.collection('record').findOne({ _id: record._id }));
  await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,5,6,8', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
  result = await powerfulStudent(problemUrl);
  check('newly transferred-in student can immediately solve current class homework', result.status === 200 && (await status(8))?.attend === 1);
  check('automatic participation and class transfer never silently rewrite the fixed roster', JSON.stringify(await rosterFor()) === originalRoster);
  const unrelated = `/p/${fixtureData.otherPid}/submit?tid=${tid}`;
  const recordsBefore = await db.collection('record').countDocuments();
  result = await student(unrelated, submission);
  check('homework submission rejects a problem not in its problem list', result.status >= 400 && result.status < 500);
  result = await student(submitUrl, { ...submission, tid: fixtureData.otherTid });
  check('conflicting query and body homework IDs are rejected', result.status >= 400 && result.status < 500);
  result = await student(`/p/${fixtureData.otherPid}/submit`, { ...submission, tid });
  check('body-only homework binding cannot submit an unrelated problem', result.status >= 400 && result.status < 500);
  check('rejected problem and tid bindings create no submissions', await db.collection('record').countDocuments() === recordsBefore);
  for (const [label, beginAtDate, penaltySinceDate] of [
    ['future', '2099-01-01', '2099-01-02'], ['ended', '2001-01-01', '2001-01-02'],
  ]) {
    result = await coach('/homework/create', { ...form, title: `QA ${label} homework`, beginAtDate, penaltySinceDate });
    check(`${label} homework fixture created`, result.status < 400 && !!result.body.tid);
    const id = String(result.body.tid);
    result = await student(`/p/${fixtureData.pid}/submit?tid=${id}`, submission);
    check(`automatic participation does not bypass ${label} homework submission time bounds`, result.status >= 400 && result.status < 500);
    if (label === 'future') {
      result = await student(`/p/${fixtureData.pid}?tid=${id}`);
      check('automatic participation does not reveal a future homework problem', result.status >= 400 && result.status < 500);
    } else check('ended homework does not create a new attendance record', !await status(4, id));
  }
  const unassignedId = new ObjectId();
  const source = await db.collection('document').findOne({ domainId: 'system', docType: 30, docId: new ObjectId(tid) });
  await db.collection('document').insertOne({ ...source, _id: new ObjectId(), docId: unassignedId, assign: [], title: 'QA old no-class homework' });
  result = await student('/homework');
  check('old homework with no assigned classes is not public to students', result.status === 200
    && !result.body.tdocs.some((doc) => String(doc.docId) === String(unassignedId)));
  result = await student(`/homework/${unassignedId}`);
  check('old no-class homework also denies student direct URLs', result.status >= 400 && result.status < 500);
  await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,5,6', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
}
async function probeMessageSubscription(credential, headers) {
  secrets.push(credential);
  return new Promise((resolve) => {
    // No Cookie or Authorization header: identity is supplied only in the
    // subscription payload, matching Hydro's browser gateway credential path.
    const url = 'ws://127.0.0.1:8899/websocket';
    // Hydro's ws dependency supports the browser headers that Node's built-in client cannot set.
    const socket = headers ? new (require('ws'))(url, { headers }) : new WebSocket(url);
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'fixture subscription check complete');
      resolve(result);
    };
    const timer = setTimeout(() => done({ timedOut: true }), 6000);
    socket.addEventListener('open', () => socket.send(JSON.stringify({ operation: 'subscribe',
      channels: ['message'], credential, request_id: 'fixture-check', subscription_id: 'fixture-check' })));
    socket.addEventListener('message', ({ data }) => {
      if (data === 'ping') { socket.send('pong'); return; }
      try {
        const payload = JSON.parse(String(data));
        if (payload.operation === 'verify' || payload.error) done(payload);
      } catch {}
    });
    socket.addEventListener('close', ({ code }) => done({ closeCode: code }));
    socket.addEventListener('error', () => done({ connectionError: true }));
  });
}
function subscriptionDenied(result) {
  return !result.accept?.length && (!!result.error || result.closeCode >= 4000 || result.reject?.includes('message'));
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(5000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function main() {
  assert.equal(process.platform, 'linux', 'Run this isolated runtime test under Linux/WSL.');
  await ensureFree(port);
  await ensureFree(8899);
  // Starting a WSL command can also start its existing boot services. Let that
  // settle before taking the baseline; no fixture processes exist yet.
  await delay(4000);
  report.isolated.existingServicesBefore = existingSockets();
  fixture = fs.mkdtempSync('/tmp/oi33-hydro-qa-');
  profile = path.join(os.homedir(), '.hydro', 'profiles', run);
  assert.ok(profile.endsWith(`/profiles/${run}`) && run.startsWith('oi33-qa-'));
  fs.mkdirSync(path.dirname(profile), { recursive: true });
  fs.mkdirSync(profile, { recursive: false });
  for (const directory of ['db', 'store', 'tmp', 'addon', 'addon/templates']) fs.mkdirSync(path.join(fixture, directory), { recursive: true });
  report.isolated.fixture = fixture;
  report.isolated.profile = profile;
  write(path.join(profile, 'config.json'), { host: '127.0.0.1', port: String(port), name: run.replaceAll('-', '_') });
  write(path.join(profile, 'addon.json'), [path.join(globalModules, '@hydrooj/ui-default'), path.join(fixture, 'addon')]);
  write(path.join(fixture, 'addon/package.json'), { name: 'oi33-qa-fixture', version: '1.0.0', main: 'index.js' });
  // Test the real repository template overlay, including main, layouts, shared
  // components and homepage partials, not just standalone teaching forms.
  fs.cpSync(path.join(root, 'templates'), path.join(fixture, 'addon/templates'), { recursive: true });
  const ready = path.join(fixture, 'ready.json');
  const seed = `
const fs = require('fs');
const { db, UserModel, DomainModel, ProblemModel, ContestModel, TrainingModel, DiscussionModel, STATUS, PRIV, PERM, SystemModel, SettingModel } = require('hydrooj');
exports.apply = async function(ctx) {
  const base = ${JSON.stringify(root)};
  require(base + '/handler/patches.ts').applyPatches(ctx);
  for (const name of ['theme', 'enrollment', 'education', 'homework-access', 'recent-learning', 'student-picker', 'personal-files', 'account-batch', 'account-username', 'editor-settings', 'timed-challenge', 'training-access', 'training-progress', 'scoreboard-identity', 'homepage', 'article', 'user']) await require(base + '/handler/' + name + '.ts').apply(ctx);
  if (!await DomainModel.get('system')) await DomainModel.add('system', 2, 'Isolated QA', 'Synthetic fixture only');
  const users = {};
  for (const [name, uid, priv] of [['nobody',0,PRIV.PRIV_DEFAULT],['qa_admin',2,PRIV.PRIV_ALL],['qa_coach',3,PRIV.PRIV_DEFAULT],['qa_student',4,PRIV.PRIV_DEFAULT],['qa_outsider',5,PRIV.PRIV_DEFAULT],['qa_new',6,PRIV.PRIV_DEFAULT],['qa_other_coach',7,PRIV.PRIV_DEFAULT],['qa_power_student',8,PRIV.PRIV_DEFAULT],['qa_coach_no_file',9,PRIV.PRIV_DEFAULT & ~PRIV.PRIV_CREATE_FILE],['qa_learning_student',10,PRIV.PRIV_DEFAULT],['qa_name_student',11,PRIV.PRIV_DEFAULT]]) {
    // Hydro guests have registration permission without the signed-in user profile bit.
    users[name] = await UserModel.create(name + '@fixture.invalid', name, ${JSON.stringify(password)}, uid, '127.0.0.1', uid === 0 ? PRIV.PRIV_REGISTER_USER : priv);
  }
  await DomainModel.addRole('system', 'coach', PERM.PERM_DEFAULT | PERM.PERM_CREATE_HOMEWORK | PERM.PERM_EDIT_HOMEWORK_SELF | PERM.PERM_EDIT_PROBLEM);
  await DomainModel.setUserRole('system', 3, 'coach', true);
  await DomainModel.setUserRole('system', 7, 'coach', true);
  await DomainModel.setUserRole('system', 9, 'coach', true);
  await DomainModel.add('qa_upload_other', 2, 'Isolated upload role QA', 'Synthetic cross-domain role fixture only');
  await DomainModel.addRole('qa_upload_other', 'coach', PERM.PERM_DEFAULT);
  await DomainModel.setUserRole('qa_upload_other', 4, 'coach', true);
  await DomainModel.addRole('system', 'qa_power_student', PERM.PERM_DEFAULT | PERM.PERM_VIEW_HIDDEN_HOMEWORK | PERM.PERM_VIEW_HIDDEN_CONTEST | PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD);
  await DomainModel.setUserRole('system', 8, 'qa_power_student', true);
  await UserModel.setById(2, { timeZone: 'Pacific/Kiritimati' });
  await UserModel.setById(3, { timeZone: 'Pacific/Honolulu' });
  for (const uid of [2,3,4,5,7,8,9,10,11]) await db.collection('oi33_user').insertOne({ _id: uid, realname_flag: uid === 2 ? 3 : 1, realname_name: 'QA ' + uid });
  // Distinct identity markers make accidental real-name/display-name exposure
  // visible in rendered HTML and JSON. These users exist only in this random DB.
  for (const [uid, uname, verified] of [[12, 'qa_public_name', true], [13, '', true], [14, 'qa_pending_name', false], [15, 'QA_SAME_NAME', true]]) {
    await UserModel.create('qa_identity_' + uid + '@example.test', uname, ${JSON.stringify(password)}, uid, '127.0.0.1', PRIV.PRIV_DEFAULT);
    await UserModel.setById(uid, { avatar: 'gravatar:qa_identity_' + uid + '@example.test' });
    await db.collection('oi33_user').insertOne({ _id: uid, realname_flag: verified ? 1 : 0,
      realname_name: uid === 15 ? 'QA_SAME_NAME' : 'QA_PRIVATE_REALNAME_' + uid,
      atcoder: 'qa_at_' + uid, atcoder_rating: 100 + uid, codeforces: 'qa_cf_' + uid, codeforces_rating: 200 + uid });
    await DomainModel.setUserInDomain('system', uid, { displayName: 'QA_PRIVATE_DISPLAYNAME_' + uid, rp: 100 + uid, rank: uid, nAccept: 1, join: true });
  }
  await UserModel.updateGroup('system', '基础班', [4]);
  await UserModel.updateGroup('system', '提高班', [4]);
  await UserModel.updateGroup('system', '仅教师可见班', []);
  await SystemModel.set('hydrooj.homepage', ${JSON.stringify('- width: 9\n  contest: 5\n  training: 10\n- width: 3\n  checkin: true\n  hitokoto: true\n  ranking: 10\n')});
  const pid = await ProblemModel.add('system', 'QA1', 'QA problem', 'Synthetic fixture only', 2);
  const otherPid = await ProblemModel.add('system', 'QA2', 'QA unrelated problem', 'Synthetic fixture only', 2);
  const trainingId = await TrainingModel.add('system', 'QA recent learning training', 'Synthetic training only', 2,
    [{ _id: 1, title: 'QA first section', pids: [pid], requireNids: [] }], 'QA training description');
  await ProblemModel.addAdditionalFile('system', pid, 'qa-note.txt', Buffer.from('QA fixture statement attachment'), 2);
  const lang = Object.keys(SettingModel.langs).find((key) => key.startsWith('cc') && !SettingModel.langs[key].disabled);
  if (!lang) throw new Error('Isolated runtime has no enabled C++ fixture language.');
  const now = Date.now();
  const tid = await ContestModel.add('system', 'QA Allowed Contest', 'Synthetic fixture', 2, 'acm', new Date(now - 60000), new Date(now + 3600000), [pid], false);
  const otherTid = await ContestModel.add('system', 'QA Other Contest', 'Synthetic fixture', 2, 'acm', new Date(now - 60000), new Date(now + 3600000), [pid], false);
  await ContestModel.edit('system', otherTid, { assign: ['仅比赛班'] });
  const articles = require(base + '/model/article.ts');
  const binding = await articles.resolveArticleBinding('system', '', await UserModel.getById('system', 2));
  const identityBinding = await articles.resolveArticleBinding('system', String(pid), await UserModel.getById('system', 2));
  const identityArticleId = await articles.addArticle({ domainId: 'system', owner: 12, title: 'QA public identity article',
    content: 'Synthetic public identity content', visibility: 'public', binding: identityBinding, ip: '127.0.0.1' });
  const identityReply = await DiscussionModel.addReply('system', identityArticleId, 13, 'Synthetic reply', '127.0.0.1');
  await DiscussionModel.addTailReply('system', identityReply, 14, 'Synthetic pending-account historical reply', '127.0.0.1');
  await DiscussionModel.addReply('system', identityArticleId, 15, 'Synthetic name-equality reply', '127.0.0.1');
  const articleContent = ${JSON.stringify('QA excerpt $\\frac{1}{2}$ and $x^2$.')};
  const articleId = await articles.addArticle({ domainId: 'system', owner: 2, title: 'QA formula article',
    content: articleContent, visibility: 'public', binding, ip: '127.0.0.1' });
  await require(base + '/handler/moderate.ts').apply(ctx);
  fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({users,pid,otherPid,lang,articleId:String(articleId),articleContent,tid:String(tid),otherTid:String(otherTid),
    identityArticleId:String(identityArticleId),trainingId:String(trainingId),acceptedStatus:STATUS.STATUS_ACCEPTED,wrongStatus:STATUS.STATUS_WRONG_ANSWER}));
};
`;
  write(path.join(fixture, 'addon/index.js'), seed);
  const env = { ...process.env, NODE_PATH: globalModules, PATH: `/root/.nix-profile/bin:${process.env.PATH}`,
    HYDRO_PROFILE: run, DEFAULT_STORE_PATH: path.join(fixture, 'store'), TMPDIR: path.join(fixture, 'tmp'), NODE_APP_INSTANCE: 'qa-fixture' };
  delete env.CI;
  delete env.DEV;
  mongoProcess = spawn(mongod, ['--dbpath', path.join(fixture, 'db'), '--bind_ip', '127.0.0.1', '--port', String(port), '--quiet'], {
    env, stdio: ['ignore', fs.openSync(path.join(fixture, 'mongo.log'), 'a'), fs.openSync(path.join(fixture, 'mongo.log'), 'a')],
  });
  client = new MongoClient(`mongodb://127.0.0.1:${port}`, { serverSelectionTimeoutMS: 500 });
  await waitFor(async () => { await client.connect(); return true; }, 'isolated Mongo');
  const db = client.db(run.replaceAll('-', '_'));
  await db.collection('system').insertMany([
    { _id: 'server.host', value: '127.0.0.1' }, { _id: 'server.port', value: 8899 },
    { _id: 'server.url', value: base }, { _id: 'server.login', value: true },
    { _id: 'session.keys', value: ['SyntheticFixtureKey2026'] },
  ]);
  // The safe non-primary instance deliberately skips Hydro's primary-worker
  // index setup. Reproduce required native indexes only in this random DB:
  // discussion uses an explicit hint, and attendance relies on unique status.
  await db.collection('document').createIndex({ domainId: 1, docType: 1, docId: 1 }, { name: 'basic', unique: true });
  await db.collection('user').createIndex({ unameLower: 1 }, { name: 'uname', unique: true });
  await db.collection('document.status').createIndex({ domainId: 1, docType: 1, docId: 1, uid: 1 }, { name: 'basic', unique: true });
  await db.collection('document').createIndex({ docType: 1, domainId: 1, hidden: 1, pin: -1, docId: -1 },
    { name: 'discussionSort', partialFilterExpression: { docType: 21 } });
  hydroProcess = spawn(node, [path.join(globalModules, 'hydrooj/bin/hydrooj.js'), '--host', '127.0.0.1', '--port', '8899'], {
    cwd: fixture, env, stdio: ['pipe', fs.openSync(path.join(fixture, 'hydro.log'), 'a'), fs.openSync(path.join(fixture, 'hydro.log'), 'a')],
  });
  console.log(`Isolated runtime starting: ${fixture}`);
  await waitFor(() => fs.existsSync(ready), 'fixture addon seed', 55000);
  await waitFor(async () => (await fetch(`${base}/login`)).status < 500, 'Hydro HTTP', 30000);
  const fixtureData = JSON.parse(fs.readFileSync(ready, 'utf8'));
  await checkHomepage(session(), 'anonymous empty');
  const anonymousUx = session();
  for (const [route, expected] of [['/login', '用户名或邮箱'], ['/lostpass', '课程老师或 OJ 管理员'],
    ['/register', '下一步设置用户名和密码'], ['/homework', '登录后查看你的作业']]) {
    const page = await anonymousUx(route, null, { html: true });
    check(`real anonymous recovery and learning guidance ${route}`, page.status === 200 && page.body.raw?.includes(expected),
      `status=${page.status}`);
  }
  const emailLogin = session();
  const longEmail = 'qa_learning_student@fixture.invalid';
  const parent = session();
  await parent('/login');
  const wrongPassword = await parent('/login', { uname: longEmail, password: 'wrong-password', rememberme: 'false' });
  check('long registered email still requires the correct password', wrongPassword.status === 403
    && wrongPassword.body.error?.name === 'LoginError');
  await login(parent, longEmail);
  const parentProfile = await parent('/realname');
  check('parent email longer than the username limit reaches the corresponding account',
    parentProfile.status === 200 && parentProfile.body.legacyVerified === true);
  await login(emailLogin, 'qa_student@fixture.invalid');
  const emailProfile = await emailLogin('/homework', null, { html: true });
  check('registered email still signs into the normal student homework view', emailProfile.status === 200
    && !emailProfile.body.raw?.includes('登录后查看你的作业') && emailProfile.body.raw?.includes('name="q"'));
  const admin = session(); const coach = session(); const student = session(); const outsider = session(); const applicant = session();
  const otherCoach = session(); const powerfulStudent = session(); const noFileCoach = session();
  await login(admin, 'qa_admin'); await login(coach, 'qa_coach'); await login(student, 'qa_student');
  await login(outsider, 'qa_outsider'); await login(applicant, 'qa_new');
  await login(otherCoach, 'qa_other_coach'); await login(powerfulStudent, 'qa_power_student');
  await login(noFileCoach, 'qa_coach_no_file');
  await checkPersonalFiles(db, { student, coach, admin, noFileCoach });
  await checkHomepageFortune(student, 'legacy verified student', true);
  for (const route of ['/discuss', '/article/mine']) {
    const article = await admin(route, null, { html: true });
    const html = article.body.raw || '';
    const excerpt = html.match(route === '/discuss'
      ? /<p class="oi33-discuss__excerpt">([\s\S]*?)<\/p>/
      : /<h2><a class="oi33-article-mine__primary-link"[\s\S]*?<\/h2>\s*<p>([\s\S]*?)<\/p>/)?.[1] || '';
    check(`real article handler hook renders formula excerpt ${route}`, article.status === 200 && !!excerpt, `status ${article.status}`);
    check(`formula excerpt keeps one TeX source and no rendered KaTeX duplication ${route}`,
      (excerpt.match(/frac\{1\}\{2\}/g) || []).length === 1 && !excerpt.includes('<span') && !excerpt.includes('<math'));
  }
  const originalArticle = await db.collection('document').findOne({ domainId: 'system', docId: new ObjectId(fixtureData.articleId) });
  check('article excerpt rendering never rewrites stored Markdown', originalArticle.content === fixtureData.articleContent);
  const phoneHeaders = { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari' };
  const androidHeaders = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
    'Sec-CH-UA-Mobile': '?1' };
  const signupLink = /<a\b(?=[^>]*oi33-mobile-signup)(?=[^>]*href="\/register")[^>]*>/;
  const mobileHome = await anonymousUx('/', null, { html: true, headers: phoneHeaders });
  check('iPhone guest sees the homepage with direct registration', mobileHome.status === 200
    && mobileHome.body.raw?.includes('oi33-home__hero') && signupLink.test(mobileHome.body.raw));
  const mobileRegister = await anonymousUx('/register', null, { html: true, headers: androidHeaders });
  check('Android guest can open registration without a redundant signup link', mobileRegister.status === 200
    && mobileRegister.body.raw?.includes('name="mail"') && !signupLink.test(mobileRegister.body.raw));
  const mobilePage = await student('/homework', null, { html: true, headers: phoneHeaders });
  check('signed-in phone user sees homework and navigation without registration', mobilePage.status === 200
    && mobilePage.body.raw?.includes('oi33-nav__main') && mobilePage.body.raw.includes('name="q"') && !signupLink.test(mobilePage.body.raw));
  const hintedPage = await student('/homework', null, { headers: { 'Sec-CH-UA-Mobile': '?1' } });
  check('mobile client hint does not block JSON responses', hintedPage.status === 200 && Array.isArray(hintedPage.body.tdocs));
  const restricted = await student('/realname/review', null, { headers: androidHeaders });
  check('a phone does not grant students account management access', restricted.status === 403);
  await checkHomepage(student, 'verified empty');
  for (const [actor, route] of [[applicant, '/realname'], [admin, '/realname/review'],
    [admin, '/oi33/accounts/batch'], [admin, '/oi33/education/access'], [coach, '/oi33/education/classes']]) {
    const html = await actor(route, null, { html: true });
    check(`real HTML template renders ${route}`, html.status === 200 && /<html/.test(html.body.raw || ''), `status ${html.status}`);
    check(`private template no-store ${route}`, /no-store/.test(html.cache));
    if (route === '/realname') {
      check('student menu uses the new real-name route and omits administrator actions', html.body.raw.includes('href="/realname"')
        && !html.body.raw.includes('href="/realname/review"') && !html.body.raw.includes('href="/oi33/enrollment"'));
      check('student form omits redundant fields and provider details',
        !/name="studentId"|学号|名册编号|DeepSeek|姓名合理性/i.test(html.body.raw));
    }
    if (route === '/realname/review') {
      check('review filters use the canonical administrator route', html.body.raw.includes('action="/realname/review"')
        && !html.body.raw.includes('action="/oi33/enrollment/review"'));
    }
  }
  const beforeCsrf = await db.collection('oi33_account_batch').countDocuments();
  const crossSite = await admin('/oi33/accounts/batch', { users: 'qa_forged,QA Forged', accountType: 'regular' }, { referer: 'https://untrusted.example.test/' });
  check('real Hydro rejects cross-origin Referer before batch creation', crossSite.status >= 400 && crossSite.status < 500);
  check('rejected cross-origin request created no preview', await db.collection('oi33_account_batch').countDocuments() === beforeCsrf);
  let result = await applicant('/homework/create');
  check('unverified account cannot create homework', result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  result = await applicant('/realname', { realName: 'QA New Student', school: 'QA School', studentId: 'QA06', requestedGroups: '基础班', revision: '0' },
    { headers: androidHeaders });
  check('new applicant submits real enrollment by Android POST', result.status < 400, JSON.stringify(result.body));
  let doc = await db.collection('oi33_enrollment').findOne({ _id: 6 });
  check('enrollment persisted pending without obsolete number', doc?.status === 'pending' && doc.revision === 1
    && !('studentId' in doc) && doc.school === 'QA School' && doc.requestedGroups.join(',') === '基础班');
  await checkHomepageFortune(applicant, 'pending applicant', false);
  result = await admin('/realname/review', { uid: '6', revision: '1', action: 'approve' });
  check('administrator approves real application over HTTP', result.status < 400, JSON.stringify(result.body));
  doc = await db.collection('oi33_enrollment').findOne({ _id: 6 });
  check('enrollment persisted approved', doc?.status === 'approved' && doc.revision === 2);
  await checkHomepageFortune(applicant, 'newly approved applicant in existing session', true);
  result = await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,6', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
  check('coach updates class membership over HTTP', result.status < 400, JSON.stringify(result.body));
  const classFixture = 'QA atomic roster';
  const groupDoc = () => db.collection('user.group').findOne({ domainId: 'system', name: classFixture });
  result = await coach('/oi33/education/classes', { operation: 'create', name: classFixture, uids: '4,6' });
  check('new class uses a dedicated creation operation', result.status < 400 && (await groupDoc())?.uids.join(',') === '4,6');
  const classNameIndex = (await db.collection('user.group').listIndexes().toArray()).find(index => index.name === 'name');
  check('class creation establishes the native atomic uniqueness index on a fresh database',
    classNameIndex?.unique === true && JSON.stringify(classNameIndex.key) === JSON.stringify({ domainId: 1, name: 1 }));
  for (const uids of ['', '4']) {
    result = await coach('/oi33/education/classes', { operation: 'create', name: classFixture, uids });
    check(`duplicate class creation cannot replace its roster (${uids || 'empty'})`, result.status >= 400 && (await groupDoc())?.uids.join(',') === '4,6');
  }
  result = await coach('/oi33/education/classes', { operation: 'create', name: classFixture + ' empty', uids: '' });
  check('a new empty teaching class is valid', result.status < 400);
  result = await coach('/oi33/education/classes', { operation: 'update', name: classFixture + ' empty', originalUids: '', uids: '4' });
  check('an explicitly empty original roster survives native optional parameter conversion', result.status < 400
    && (await db.collection('user.group').findOne({ domainId: 'system', name: classFixture + ' empty' }))?.uids.join(',') === '4');
  result = await coach('/oi33/education/classes', { operation: 'update', name: classFixture + ' empty', originalUids: '4', uids: '', allowEmpty: 'true' });
  check('a teacher can explicitly confirm clearing a roster', result.status < 400
    && (await db.collection('user.group').findOne({ domainId: 'system', name: classFixture + ' empty' }))?.uids.length === 0);
  const concurrentCreates = await Promise.all([coach('/oi33/education/classes', { operation: 'create', name: classFixture + ' race', uids: '4' }),
    otherCoach('/oi33/education/classes', { operation: 'create', name: classFixture + ' race', uids: '6' })]);
  check('concurrent same-name creation succeeds exactly once', concurrentCreates.filter((response) => response.status < 400).length === 1
    && await db.collection('user.group').countDocuments({ domainId: 'system', name: classFixture + ' race' }) === 1);
  const concurrentEdits = await Promise.all([coach('/oi33/education/classes', { operation: 'update', name: classFixture, originalUids: '4,6', uids: '4' }),
    otherCoach('/oi33/education/classes', { operation: 'update', name: classFixture, originalUids: '4,6', uids: '6' })]);
  check('concurrent roster edit rejects the stale update', concurrentEdits.filter((response) => response.status < 400).length === 1
    && (await groupDoc()).uids.length === 1);
  const remainingUids = (await groupDoc()).uids.join(',');
  result = await coach('/oi33/education/classes', { operation: 'update', name: classFixture, originalUids: remainingUids, uids: '' });
  check('clearing a populated class requires explicit confirmation', result.status >= 400 && (await groupDoc()).uids.join(',') === remainingUids);
  await db.collection('user.group').deleteMany({ domainId: 'system', name: { $in: [classFixture, classFixture + ' race', classFixture + ' empty'] } });
  await homeworkDefaults(admin, 'administrator', 'Pacific/Kiritimati');
  const defaults = await homeworkDefaults(coach, 'coach', 'Pacific/Honolulu');
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const homework = { operation: 'update', title: 'QA homework', content: 'Fixture homework', pids: String(fixtureData.pid),
    beginAtDate: yesterday, beginAtTime: '00:00', penaltySinceDate: tomorrow, penaltySinceTime: '23:59',
    extensionDays: '0', penaltyRules: '{}', rated: 'false', classNames: '基础班,提高班' };
  result = await student('/homework/create', homework);
  check('verified student cannot create homework', result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  result = await coach('/homework/create', homework);
  check('coach creates homework over real core route', result.status < 400, JSON.stringify(result.body));
  const roster = await db.collection('oi33_education_roster').findOne({});
  check('homework snapshot includes class union once', roster?.entries.length === 2 && roster.entries.some((entry) => entry.uid === 4) && roster.entries.some((entry) => entry.uid === 6), JSON.stringify(roster));
  const homeworkId = String(roster.tid);
  const originalEditor = await coach(`/homework/${homeworkId}/edit`, null, { html: true });
  check('edit GET preserves existing custom start and deadline instead of resetting them', originalEditor.status === 200
    && dateText(attribute(inputTag(originalEditor.body.raw || '', 'beginAtDate'), 'value')) === yesterday
    && dateText(attribute(inputTag(originalEditor.body.raw || '', 'penaltySinceDate'), 'value')) === tomorrow
    && attribute(inputTag(originalEditor.body.raw || '', 'penaltySinceTime'), 'value') === '23:59');
  await checkHomepage(student, 'matching student with homework', true);
  await checkHomepage(outsider, 'outside-class empty');
  result = await outsider(`/homework/${homeworkId}`);
  check('student outside all classes denied homework detail', result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  result = await student(`/homework/${homeworkId}`);
  check('matching class can view homework', result.status < 400, JSON.stringify(result.body));
  for (const [actor, role] of [[student, 'student'], [coach, 'coach']]) {
    const detail = await actor(`/homework/${homeworkId}`, null, { html: true });
    check(`real homework detail and sidebar HTML renders for ${role}`,
      detail.status === 200 && (detail.body.raw || '').includes('QA homework')
        && (detail.body.raw || '').includes('<html'),
      `status ${detail.status}; ${detail.status === 200 ? '' : (detail.body.raw || '').slice(-5000)}`);
  }
  result = await coach(`/oi33/education/homework/${homeworkId}`);
  check('coach progress includes never-started students', result.status < 400 && result.body.summary?.total === 2 && result.body.summary?.notStarted === 2, JSON.stringify(result.body));
  await coach('/oi33/education/classes', { operation: 'update', name: '基础班', uids: '4,5,6', originalUids: (await db.collection('user.group').findOne({ domainId: 'system', name: '基础班' })).uids.join(',') });
  const unchanged = await db.collection('oi33_education_roster').findOne({ _id: roster._id });
  check('class change does not silently rewrite historical snapshot', unchanged.entries.length === 2);
  await checkEmptyHomeworkLifecycle(db, coach, student, defaults, fixtureData.pid);
  await checkHomeworkAccess(db, { coach, otherCoach, student, applicant, outsider, powerfulStudent }, fixtureData);
  const learningStudent = session();
  await login(learningStudent, 'qa_learning_student');
  await checkLearningUx({ db, check, guestLoginOnly, actors: { admin, coach, otherCoach, student, applicant, outsider, learningStudent },
    fixtureData, session, login });
  await checkEditorSettings({ db, check, guestLoginOnly, actors: { student, outsider }, fixtureData, session, login });
  await checkChallengeSettings({ check, db, student, coach, session, login, fixtureData, password });
  await checkAccountUsername({ db, check, session, login, password });
  await checkPublicStudentIdentity({ db, check, actors: { student, coach, admin }, fixtureData, session, login, report });
  await checkStudentScoreboardIdentity({ db, check, actors: { student, applicant, admin }, fixtureData });
  await checkArticleUx({ db, check, actors: { student, outsider, admin, coach }, fixtureData });
  const multiple = new URLSearchParams({ users: 'qa_regular,QA Regular,R01', accountType: 'regular' });
  multiple.append('groups', '基础班'); multiple.append('groups', '提高班');
  result = await admin('/oi33/accounts/batch', multiple);
  check('native multi-select group fields accepted by Hydro decorators', result.status < 400, JSON.stringify(result.body));
  const regularBatch = await db.collection('oi33_account_batch').findOne({ 'rows.username': 'qa_regular' });
  check('native multi-select preview preserves both groups', regularBatch?.groups.length === 2);
  result = await admin('/oi33/accounts/batch', { users: 'qa_temporary,QA Temp,T01', accountType: 'temporary', groups: '', contestIds: fixtureData.tid,
    validFrom: new Date(Date.now() - 1000).toISOString(), validUntil: new Date(Date.now() + 3600000).toISOString() });
  check('temporary batch preview over HTTP', result.status < 400, JSON.stringify(result.body));
  const batch = await db.collection('oi33_account_batch').findOne({ owner: 2, accountType: 'temporary' });
  check('preview has no account yet', !await db.collection('user').findOne({ uname: 'qa_temporary' }));
  result = await admin(`/oi33/accounts/batch/${batch._id}`, { confirmed: 'true' });
  check('temporary batch confirmed over HTTP', result.status < 400 && result.body.credentials?.length === 1, JSON.stringify(result.body.batch));
  const credential = result.body.credentials[0];
  secrets.push(credential.password);
  const temp = session();
  await login(temp, 'qa_temporary', credential.password);
  const normalToken = await db.collection('token').findOne({ uid: 4, tokenType: 0 });
  const tempToken = await db.collection('token').findOne({ uid: credential.uid, tokenType: 0 });
  check('fixture login sessions exist for WebSocket credential tests', !!normalToken && !!tempToken);
  let subscription = await probeMessageSubscription(normalToken._id);
  check('anonymous WebSocket accepts verified regular user credential subscription', subscription.accept?.includes('message:4'), JSON.stringify(subscription));
  subscription = await probeMessageSubscription(normalToken._id, phoneHeaders);
  check('iPhone WebSocket accepts a verified student subscription', subscription.accept?.includes('message:4'), JSON.stringify(subscription));
  subscription = await probeMessageSubscription(tempToken._id);
  check('anonymous WebSocket rejects temporary credential message subscription', subscriptionDenied(subscription), JSON.stringify(subscription));
  subscription = await probeMessageSubscription(tempToken._id, androidHeaders);
  check('Android WebSocket retains temporary account restrictions', subscriptionDenied(subscription), JSON.stringify(subscription));
  result = await temp(`/contest/${fixtureData.tid}`);
  check('temporary account can open assigned contest', result.status < 400, JSON.stringify(result.body));
  result = await temp(`/contest/${fixtureData.otherTid}`);
  check('temporary account cannot open another contest', result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  result = await temp('/p');
  check('temporary account cannot browse unrestricted problem bank', result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  await db.collection('oi33_enrollment').updateOne({ _id: credential.uid }, { $set: { validUntil: new Date(Date.now() - 1000) } });
  result = await temp(`/contest/${fixtureData.tid}`);
  check('expiry enforced on existing logged-in session', result.status >= 400 && result.status < 500, JSON.stringify(result.body));
  check('expired account and history retained', !!await db.collection('user').findOne({ _id: credential.uid }));
  await db.collection('oi33_enrollment').updateOne({ _id: 6 }, { $set: { enabled: false } });
  const disabledToken = await db.collection('token').findOne({ uid: 6, tokenType: 0 });
  check('fixture disabled account still has an existing login session', !!disabledToken);
  subscription = await probeMessageSubscription(disabledToken._id);
  check('anonymous WebSocket rejects disabled credential message subscription', subscriptionDenied(subscription), JSON.stringify(subscription));
  report.ok = true;
}

main().catch((error) => { report.error = error.stack; console.error(error.message); process.exitCode = 1; }).finally(async () => {
  await stop(hydroProcess);
  await client?.close();
  await stop(mongoProcess);
  report.isolated.existingServicesAfter = existingSockets();
  report.isolated.existingServicesUnchanged = JSON.stringify(report.isolated.existingServicesBefore)
    === JSON.stringify(report.isolated.existingServicesAfter);
  report.isolated.fixturePortsReleased = !listeningSockets().some((line) => /:(8899|27019)\s/.test(line));
  if (fixture && fs.existsSync(path.join(fixture, 'hydro.log'))) {
    const runtimeLog = fs.readFileSync(path.join(fixture, 'hydro.log'), 'utf8');
    report.isolated.runtimeLogContainsFixtureSecret = secrets.some((secret) => runtimeLog.includes(secret));
    report.isolated.runtimeLogContainsRawMessageEvent = runtimeLog.includes('MessageEvent');
  }
  if (!report.isolated.existingServicesUnchanged || !report.isolated.fixturePortsReleased
    || report.isolated.runtimeLogContainsFixtureSecret || report.isolated.runtimeLogContainsRawMessageEvent) {
    report.ok = false;
    process.exitCode = 1;
    console.error('Fixture cleanup, unchanged-service, or safe-log check failed; inspect the isolated report.');
  }
  report.finishedAt = new Date().toISOString();
  // Even a failed assertion must never retain a generated password in a report.
  let safe = JSON.stringify(report, null, 2);
  for (const secret of secrets) safe = safe.replaceAll(secret, '[REDACTED FIXTURE SECRET]');
  if (fixture) write(path.join(fixture, 'report.json'), safe);
  const reports = path.join(__dirname, 'reports');
  fs.mkdirSync(reports, { recursive: true });
  write(path.join(reports, `${run}.json`), safe);
  console.log(`Report: ${path.join(reports, `${run}.json`)}; fixture processes stopped. Fixture data retained only at ${fixture}.`);
});
