import { installChallengeClipboard } from './challenge-clipboard';
import { editorDraftKey } from './editor-draft-guard';
import {
    Attempt, formatTime, MAX_MINUTES, readAttempt, remaining, resolveRecords, trackSubmission, validMinutes,
} from './timed-challenge';

type Store = { getState(): any; subscribe(callback: () => void): () => void };
type Root = HTMLElement & { oi33Challenge?: { open: () => void; pending: () => string[] } };

function challengeKey(user: any, context: any) {
    const draft = editorDraftKey(user, context);
    if (!draft || user._id <= 0 || !context.canViewRecord || !context.postSubmitUrl
        || ['objective', 'submit_answer'].includes(context.pdoc.config?.type)) return null;
    return 'oi33/challenge/' + draft;
}

function read(key: string) {
    try { return sessionStorage.getItem(key); } catch { return null; }
}

function save(key: string, value: string | null) {
    try {
        if (value == null) sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, value);
        return true;
    } catch { return false; }
}

function button(label: string, className: string, click: () => void) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.className = className;
    element.addEventListener('click', click);
    return element;
}

function stopwatch() {
    const icon = document.createElement('span');
    icon.className = 'icon icon-stopwatch';
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

// Reuse the native, permission-gated entry point, including its loading state.
export function installChallengeEntry(link: HTMLAnchorElement, user: any, context: any) {
    const key = challengeKey(user, context);
    const root = document.querySelector<Root>('#scratchpad');
    if (!key || !root || link.dataset.oi33ChallengeEntry) return;
    link.dataset.oi33ChallengeEntry = '1';
    const item = document.createElement('li');
    item.className = 'menu__item scratchpad--hide nojs--hide oi33-problem-action--challenge';
    const launch = button('限时挑战', 'menu__link oi33-problem-action__link', () => {
        root.dataset.startChallenge = '1';
        link.click();
        root.oi33Challenge?.open();
    });
    launch.prepend(stopwatch(), ' ');
    item.append(launch);
    link.closest('li')?.after(item);
    if (readAttempt(read(key), Date.now())) {
        window.setTimeout(() => {
            if (link.isConnected && !document.body.classList.contains('mode--scratchpad')) link.click();
        });
    }
}

export function installTimedChallenge(root: Root, container: HTMLElement, editor: any, store: Store,
    user: any, context: any, recover: () => void) {
    const sessionKey = challengeKey(user, context) || '';
    const toolbar = root.querySelector('.scratchpad__toolbar');
    if (!sessionKey || !toolbar || root.dataset.oi33DraftGuard !== '1') return;
    const backupKey = sessionKey + '/backup';
    const scope = {
        uid: user._id, domain: context.pdoc.domainId, pid: context.pdoc.docId,
        contest: new URL(context.postSubmitUrl, location.href).searchParams.get('tid') || undefined,
    };
    let attempt: Attempt | undefined;
    let timer: number | undefined;
    let lastSubmission = store.getState().state?.oi33Submission;
    let release: (() => void) | undefined;
    let lastCode: string;
    let storageFailed = false;
    let lastNotice = 0;
    const control = button('', 'oi33-challenge-control', open);
    control.setAttribute('aria-haspopup', 'dialog');
    const label = document.createElement('span');
    control.append(stopwatch(), label);
    toolbar.append(control);
    const banner = document.createElement('div');
    banner.className = 'oi33-challenge-banner';
    banner.setAttribute('role', 'status');
    banner.hidden = true;
    toolbar.after(banner);
    // Monaco's minimum content height otherwise pushes the last lines
    // underneath the self-test pane when the notice appears.
    const resize = new ResizeObserver(() => {
        if (container.clientWidth && container.clientHeight) editor.layout();
    });
    resize.observe(container);
    const dialog = document.createElement('dialog');
    dialog.className = 'oi33-challenge-dialog';
    dialog.setAttribute('aria-labelledby', 'oi33-challenge-title');
    dialog.addEventListener('keydown', (event) => event.stopPropagation());
    document.body.append(dialog);

    function restore() {
        const backup = read(backupKey);
        const model = editor.getModel();
        if (release || !backup || !model) return;
        // A single undo restores the student's challenge solution.
        editor.pushUndoStop();
        editor.executeEdits('oi33.restoreDraft', [{ range: model.getFullModelRange(), text: backup }]);
        editor.pushUndoStop();
        dialog.close();
        banner.hidden = true;
        editor.focus();
    }

    function notice(message: string, kind = 'info') {
        banner.dataset.kind = kind;
        const body = document.createElement('span');
        body.textContent = message;
        const dismiss = button('×', 'oi33-challenge-dismiss', () => { banner.hidden = true; });
        dismiss.setAttribute('aria-label', '关闭提示');
        banner.replaceChildren(body);
        if (!release && read(backupKey)) {
            const revert = button('恢复原草稿', 'oi33-challenge-restore', restore);
            revert.title = '恢复挑战前的草稿，可用 Ctrl+Z 撤销';
            banner.append(revert);
        }
        banner.append(dismiss);
        banner.hidden = false;
    }

    function idle() {
        control.dataset.state = 'idle';
        control.removeAttribute('aria-label');
        control.title = '设置本题的挑战时长';
        label.textContent = '限时挑战';
    }

    function unlock() {
        window.clearTimeout(timer);
        release?.();
        release = undefined;
        if (dialog.open) dialog.close();
        save(sessionKey, null);
        idle();
    }

    function finish(message: string, kind = 'info') {
        attempt = undefined;
        unlock();
        notice(message, kind);
    }

    function tick() {
        if (!attempt || !release) return;
        window.clearTimeout(timer);
        const left = remaining(attempt, Date.now());
        if (left <= 0) {
            if (attempt.posting != null || attempt.pending.length) {
                unlock();
                notice('时间到，已回到普通模式。正在等待限时内提交的评测结果。');
            } else finish('时间到，挑战未通过。已回到普通模式，代码已保留。', 'timeout');
            return;
        }
        const text = formatTime(left);
        control.dataset.state = left <= 60000 ? 'urgent' : 'active';
        control.title = '挑战剩余 ' + text + '，点击结束挑战';
        control.setAttribute('aria-label', control.title);
        if (label.textContent !== text) label.textContent = text;
        timer = window.setTimeout(tick, (left - 1) % 1000 + 1);
    }

    function persist() {
        if (!attempt || !release || storageFailed) return;
        lastCode = store.getState().editor.code;
        if (!save(sessionKey, JSON.stringify({ ...attempt, code: editor.getValue() }))) {
            storageFailed = true;
            save(sessionKey, null);
            notice('本次挑战仅在当前页面有效，请勿刷新或离开。');
        }
    }

    function update() {
        const { state, records, editor: current } = store.getState();
        const submission = state?.oi33Submission;
        const changed = lastSubmission !== submission;
        lastSubmission = submission;
        if (!attempt) return;
        if (changed && submission) trackSubmission(attempt, submission, Date.now());
        const count = attempt.pending.length;
        const elapsed = count ? resolveRecords(attempt, records.items, scope) : undefined;
        if (elapsed != null) return finish('挑战成功 · 用时 ' + formatTime(elapsed) + '，已回到普通模式。', 'success');
        if (!release) {
            if (attempt.posting == null && !attempt.pending.length) {
                finish('挑战未通过，已回到普通模式，代码已保留。', 'timeout');
            }
        } else if (changed || count !== attempt.pending.length || current.code !== lastCode) persist();
        if (changed && attempt?.pending.length) recover();
    }

    function begin(next: Attempt, code: string) {
        storageFailed = false;
        lastNotice = 0;
        banner.hidden = true;
        if (dialog.open) dialog.close();
        attempt = next;
        release = installChallengeClipboard(container, editor, () => {
            if (Date.now() - lastNotice < 2000) return;
            lastNotice = Date.now();
            notice('限时挑战中，只能粘贴本次在同一输入框内复制的内容。');
        });
        // setValue resets undo history. A previous solution must not be
        // recoverable with Ctrl+Z until this attempt has finished.
        editor.setValue(code);
        editor.focus();
        persist();
        tick();
        update();
        if (attempt?.pending.length) recover();
    }

    function open() {
        delete root.dataset.startChallenge;
        if (dialog.open) return;
        const active = !!release;
        const title = document.createElement('h2');
        title.id = 'oi33-challenge-title';
        title.append(stopwatch(), active ? '结束挑战？' : '限时挑战');
        const text = document.createElement('p');
        const actions = document.createElement('div');
        actions.className = 'oi33-challenge-actions';
        const cancel = button(active ? '继续挑战' : '取消', '', () => dialog.close());
        dialog.replaceChildren(title);
        if (active) {
            text.textContent = '倒计时仍在继续。结束后保留当前代码，回到普通编程模式。';
            actions.append(cancel, button('结束挑战', 'oi33-challenge-confirm', () => {
                finish('已结束挑战，当前代码已保留。');
                editor.focus();
            }));
        } else {
            const durations = document.createElement('div');
            durations.className = 'oi33-challenge-durations';
            const field = document.createElement('label');
            const input = document.createElement('input');
            input.type = 'number';
            input.min = '1';
            input.max = String(MAX_MINUTES);
            input.step = '1';
            input.placeholder = '自定义';
            input.setAttribute('aria-label', '挑战时长（分钟）');
            input.title = '自定义 1 至 ' + MAX_MINUTES + ' 分钟';
            field.append(input, '分钟');
            const error = document.createElement('div');
            error.className = 'oi33-challenge-error';
            error.setAttribute('role', 'alert');
            let presetMinutes: number | undefined;
            const start = () => {
                const minutes = presetMinutes ?? input.valueAsNumber;
                if (!validMinutes(minutes)) {
                    error.textContent = '请输入 1 至 ' + MAX_MINUTES + ' 之间的整数。';
                    input.focus();
                    return;
                }
                if (store.getState().ui.isPosting) {
                    error.textContent = '正在发送提交，请稍后再试。';
                    return;
                }
                const previous = editor.getValue();
                if (previous && !save(backupKey, previous)) {
                    error.textContent = '无法备份当前草稿，请先保存代码或释放浏览器存储空间。';
                    return;
                }
                begin({ start: Date.now(), minutes, pending: [] }, '');
            };
            const options = [10, 20, 30, 60];
            const presets = options.map((n) => button(n + ' 分钟', '', () => select(n)));
            function select(value?: number) {
                presetMinutes = value;
                if (value) input.value = '';
                presets.forEach((preset, i) => preset.setAttribute('aria-pressed', String(value === options[i])));
                error.textContent = '';
            }
            select(30);
            input.addEventListener('input', () => select());
            input.addEventListener('keydown', (event) => { if (event.key === 'Enter') start(); });
            durations.append(...presets, field);
            dialog.append(durations);
            text.textContent = '在倒计时结束前正式提交并通过即为成功。以提交时间为准，自测不计入，正式提交照常计分。';
            const hint = document.createElement('p');
            hint.textContent = '从空白开始，仅允许在同一输入框内复制粘贴。超时保留代码，原草稿可在本标签页恢复。';
            dialog.append(text, hint, error);
            if (read(backupKey)) actions.append(button('恢复原草稿', 'oi33-challenge-restore', restore));
            actions.append(cancel, button('开始挑战', 'oi33-challenge-confirm', start));
        }
        if (active) dialog.append(text);
        dialog.append(actions);
        dialog.showModal();
    }

    function quit(event: Event) {
        if (!release || dialog.open) return;
        if (event instanceof KeyboardEvent) {
            if (!event.altKey || event.key.toLowerCase() !== 'q') return;
        } else if (!(event.target instanceof Element && event.target.closest('[name="problem-sidebar__quit-scratchpad"]'))) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        open();
    }

    const unsubscribe = store.subscribe(update);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('pageshow', tick);
    window.addEventListener('click', quit, true);
    window.addEventListener('keydown', quit, true);
    root.oi33Challenge = { open, pending: () => attempt?.pending.map((p) => p.rid) || [] };
    editor.onDidDispose(() => {
        unsubscribe();
        resize.disconnect();
        release?.();
        window.clearTimeout(timer);
        document.removeEventListener('visibilitychange', tick);
        window.removeEventListener('pageshow', tick);
        window.removeEventListener('click', quit, true);
        window.removeEventListener('keydown', quit, true);
        control.remove();
        banner.remove();
        dialog.remove();
        delete root.oi33Challenge;
    });

    idle();
    const saved = readAttempt(read(sessionKey), Date.now());
    if (saved && remaining(saved.attempt, Date.now()) <= 0) {
        // Never overwrite a newer normal draft with an expired tab snapshot.
        attempt = saved.attempt;
        save(sessionKey, null);
        if (attempt.pending.length) {
            notice('时间到，已回到普通模式。正在等待限时内提交的评测结果。');
            recover();
        }
        update();
    } else if (saved) begin(saved.attempt, saved.code);
    else if (root.dataset.startChallenge) open();
}
