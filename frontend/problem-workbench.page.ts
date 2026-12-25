import { EDITOR_BUILTIN_THEMES as BUILTIN_EDITOR_THEMES, EDITOR_CUSTOM_THEMES as CUSTOM_EDITOR_THEMES, isEditorTheme } from '../model/editor-settings-policy';
import {
    $, addPage, ctx, i18n, loadMonaco, NamedPage, Notification, request,
} from '@hydrooj/ui-default';
import { EDITOR_FONT_MAX, EDITOR_FONT_MIN, installEditorWheelZoom } from './editor-wheel-zoom';
import { installPretestFeedback } from './pretest-feedback';
import { installSampleActions } from './sample-actions';
import { createEditorSettingsSync } from './editor-account-settings';
import { installEditorDraftGuard } from './editor-draft-guard';
import { createRecordResultRecovery } from './record-result-recovery';
import { installChallengeEntry, installTimedChallenge } from './problem-challenge';
import './problem-workbench.css';
import './problem-challenge.css';

const problemPages = ['problem_detail', 'contest_detail_problem', 'homework_detail_problem'];
const STATUS_CODES: Record<number, string> = {
    0: 'pending',
    1: 'pass',
    2: 'fail',
    3: 'fail',
    4: 'fail',
    5: 'fail',
    6: 'fail',
    7: 'fail',
    8: 'fail',
    9: 'ignored',
    10: 'fail',
    11: 'fail',
    20: 'progress',
    21: 'progress',
    22: 'progress',
    30: 'ignored',
    31: 'ignored',
    32: 'pass',
    33: 'fail',
};
const STATUS_TEXTS: Record<number, string> = {
    0: 'Waiting',
    1: 'Accepted',
    2: 'Wrong Answer',
    3: 'Time Exceeded',
    4: 'Memory Exceeded',
    5: 'Output Exceeded',
    6: 'Runtime Error',
    7: 'Compile Error',
    8: 'System Error',
    9: 'Cancelled',
    10: 'Unknown Error',
    11: 'Hacked',
    20: 'Running',
    21: 'Compiling',
    22: 'Fetched',
    30: 'Ignored',
    31: 'Format Error',
    32: 'Hack Successful',
    33: 'Hack Unsuccessful',
};

const EDITOR_THEME_STORAGE_KEY = 'oi33/editor-theme';
function readEditorStorage(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; }
}
function writeEditorStorage(key: string, value: string) {
    try { localStorage.setItem(key, value); return true; } catch { return false; }
}
const loadedEditorThemes = new Set<string>();
const configuredScratchpadEditors = new WeakSet<object>();
let accountSettings: ReturnType<typeof createEditorSettingsSync> | undefined;
let accountSettingsUid = 0;
let accountSettingsStatus = 'local';
let accountSettingsRestore: Promise<void> = Promise.resolve();
let accountSettingsUpdateUi = () => {};

function displaySettingsSyncStatus() {
    document.querySelectorAll<HTMLButtonElement>('[data-editor-sync-status]').forEach((element) => {
        element.textContent = ({ local: '设置保存在当前浏览器', saving: '正在同步到账号…',
            saved: '已同步到账号', failed: '同步失败，点击重试' })[accountSettingsStatus];
        element.disabled = accountSettingsStatus !== 'failed';
        element.dataset.state = accountSettingsStatus;
    });
}

function initializeAccountSettings(toolbar: HTMLElement, store: ScratchpadStore) {
    const snapshot = (window as any).UiContext?.oi33EditorSettings;
    if (!snapshot || !Number.isSafeInteger(snapshot.uid) || snapshot.uid <= 0) return;
    const dark = document.documentElement.classList.contains('theme--dark')
        || document.body.classList.contains('theme--dark');
    const restore = () => {
        accountSettingsRestore = accountSettingsRestore.catch(() => {}).then(async () => {
            if (!toolbar.isConnected || accountSettingsUid !== snapshot.uid) return;
            const { customOptions } = await loadMonaco([]);
            if (accountSettingsUid !== snapshot.uid) return;
            const settings = accountSettings!.get();
            commitEditorSetting(store, customOptions, 'fontSize', settings.fontSize, false);
            commitEditorSetting(store, customOptions, 'tabSize', settings.tabSize, false);
            const font = toolbar.querySelector<HTMLSelectElement>('[data-oi33-editor-font-size]');
            const tab = toolbar.querySelector<HTMLSelectElement>('[data-oi33-editor-tab-size]');
            const theme = toolbar.querySelector<HTMLSelectElement>('[data-oi33-editor-theme]');
            if (font) font.value = String(settings.fontSize);
            if (tab) tab.value = String(settings.tabSize);
            if (theme) theme.value = settings.theme;
            await applyEditorTheme(store, settings.theme, false,
                () => accountSettingsUid === snapshot.uid && accountSettings!.get().theme === settings.theme);
        }).catch(() => {
            if (accountSettingsUid !== snapshot.uid || !toolbar.isConnected) return;
            accountSettingsStatus = 'failed';
            displaySettingsSyncStatus();
        });
    };
    accountSettingsUpdateUi = restore;
    if (!accountSettings || accountSettingsUid !== snapshot.uid) {
        accountSettings?.dispose();
        accountSettingsUid = snapshot.uid;
        accountSettings = createEditorSettingsSync({
            snapshot, storage: {
                getItem: (key) => window.localStorage.getItem(key),
                setItem: (key, value) => window.localStorage.setItem(key, value),
            }, defaultTheme: dark ? 'vs-dark' : 'vs',
            load: () => request.get('/oi33/editor-settings'),
            save: async (patch, initialize) => {
                const response = await fetch('/oi33/editor-settings', {
                    method: 'POST', credentials: 'same-origin', keepalive: true,
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify({ expectedUid: snapshot.uid, ...(initialize ? { initialize: true } : {}), ...patch }),
                });
                if (!response.ok) throw new Error('编辑器设置同步失败');
                return response.json();
            },
            onChange: () => accountSettingsUpdateUi(),
            onStatus: (state) => {
                if (accountSettingsUid !== snapshot.uid) return;
                accountSettingsStatus = state;
                displaySettingsSyncStatus();
            },
        });
    } else void accountSettings.reload();
    restore();
}

type ScratchpadStore = {
    dispatch: (action: any) => any;
    getState: () => any;
    subscribe: (listener: () => void) => () => void;
    replaceReducer: (reducer: (state: any, action: any) => any) => void;
};

type ScratchpadRoot = HTMLElement & {
    oi33Unsubscribe?: () => void;
    oi33ModeObserver?: MutationObserver;
    oi33Pretest?: ReturnType<typeof installPretestFeedback>;
    oi33Challenge?: { open: () => void; pending: () => string[] };
};

type RecordsPanel = HTMLElement & {
    oi33RecordItems?: any;
    oi33RecordLoading?: boolean;
    oi33RecordRows?: any;
};

const RECORDS_ZERO_CONTEST = '000000000000000000000000';

function getScratchpadStore(): ScratchpadStore | null {
    return (ctx as any).scratchpad?.store || null;
}

function removeLegacyScratchpadRail(root: HTMLElement, store: ScratchpadStore) {
    const scratchpad = (ctx as any).scratchpad;
    const problemPage = scratchpad?.pages?.problem;
    if (problemPage && scratchpad.pages.settings) {
        if (store.getState().ui?.activePage !== 'problem') {
            store.dispatch({
                type: 'SCRATCHPAD_SWITCH_TO_PAGE',
                payload: 'problem',
            });
        }
        delete scratchpad.pages.settings;
        scratchpad.addPage('problem', problemPage.icon, problemPage.component);
    }
    const updateFallback = () => {
        const firstPane = root.querySelector<HTMLElement>(
            ':scope > .split-view-horizontal > .split-view-container > .split-view-view:first-child',
        );
        root.classList.toggle('oi33-scratchpad-layout-fallback', (firstPane?.getBoundingClientRect().width || 0) > 2);
    };
    window.requestAnimationFrame(() => {
        updateFallback();
        window.requestAnimationFrame(updateFallback);
    });
    window.setTimeout(updateFallback, 160);
}

function createElement<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = '',
    text = '',
) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
}

function recordDetailUrl(recordId: string) {
    const template = decodeURIComponent((window as any).UiContext?.getRecordDetailUrl || '');
    return template
        .replace('{rid}', encodeURIComponent(recordId))
        .replace('%7Brid%7D', encodeURIComponent(recordId));
}

function recordTime(recordId: string) {
    const timestamp = Number.parseInt(recordId.slice(0, 8), 16) * 1000;
    if (!Number.isFinite(timestamp)) return '';
    return new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).format(new Date(timestamp));
}

function renderScratchpadRecords(panel: RecordsPanel, store: ScratchpadStore) {
    const list = panel.querySelector<HTMLElement>('[data-oi33-record-list]');
    const count = panel.parentElement?.querySelector<HTMLElement>('[data-oi33-record-count]');
    if (!list) return;

    const state = store.getState();
    const rows = state.records?.rows || [];
    const items = state.records?.items || {};
    const loading = !!state.ui?.records?.isLoading;
    if (panel.oi33RecordRows === rows
        && panel.oi33RecordItems === items
        && panel.oi33RecordLoading === loading) return;
    panel.oi33RecordRows = rows;
    panel.oi33RecordItems = items;
    panel.oi33RecordLoading = loading;
    const records = (state.records?.rows || [])
        .map((recordId: string) => state.records?.items?.[recordId])
        .filter((record: any) => record && String(record.contest || '') !== RECORDS_ZERO_CONTEST);

    if (count) count.textContent = records.length ? String(records.length) : '';
    list.replaceChildren();
    if (loading && !records.length) {
        const loading = createElement('div', 'oi33-scratchpad-records__empty');
        loading.append(
            createElement('span', 'oi33-scratchpad-records__spinner'),
            document.createTextNode('正在加载提交记录…'),
        );
        list.append(loading);
        return;
    }
    if (!records.length) {
        const empty = createElement('div', 'oi33-scratchpad-records__empty');
        empty.append(
            createElement('span', 'icon icon-flag oi33-scratchpad-records__empty-icon'),
            createElement('strong', '', '还没有提交记录'),
            createElement('span', '', '完成代码后，递交结果会显示在这里。'),
        );
        list.append(empty);
        return;
    }

    records.forEach((record: any) => {
        const statusCode = STATUS_CODES[record.status] || 'pending';
        const statusText = STATUS_TEXTS[record.status] ? i18n(STATUS_TEXTS[record.status]) : '等待评测';
        const link = createElement('a', 'oi33-scratchpad-record');
        link.href = recordDetailUrl(String(record._id));
        link.target = '_blank';
        link.rel = 'noopener';

        const status = createElement('span', `oi33-scratchpad-record__status record-status--text ${statusCode}`);
        status.append(
            createElement('span', `icon record-status--icon ${statusCode}`),
            document.createTextNode(String(statusText)),
        );

        const meta = createElement('span', 'oi33-scratchpad-record__meta');
        const metaParts = [record.lang || record.language || ''];
        if (record.testCases?.length && Number.isFinite(record.time)) metaParts.push(`${(record.time / 1000).toFixed(2)}s`);
        if (record.testCases?.length && Number.isFinite(record.memory)) metaParts.push(`${Math.max(1, Math.ceil(record.memory / 1000))} MB`);
        meta.textContent = metaParts.filter(Boolean).join(' · ');

        const score = createElement('strong', 'oi33-scratchpad-record__score', `${record.score ?? '-'} 分`);
        const time = createElement('time', 'oi33-scratchpad-record__time', recordTime(String(record._id)));
        link.append(status, meta, score, time, createElement('span', 'icon icon-chevron-right oi33-scratchpad-record__arrow'));
        list.append(link);
    });
}

function loadScratchpadRecords(store: ScratchpadStore) {
    if (!(window as any).UiContext?.canViewRecord) return;
    store.dispatch({
        type: 'SCRATCHPAD_RECORDS_LOAD_SUBMISSIONS',
        payload: request.get((window as any).UiContext.getSubmissionsUrl),
    });
}

let activeResultRecovery: { root: HTMLElement; dispose: () => void; update: () => void } | undefined;
function installRecordResultRecovery(root: ScratchpadRoot, store: ScratchpadStore) {
    if (activeResultRecovery?.root === root) return;
    activeResultRecovery?.dispose();
    const user = (window as any).UserContext;
    const problem = (window as any).UiContext?.pdoc;
    if (!Number.isSafeInteger(user?._id) || !problem?.domainId || problem.docId == null) return;
    const notice = createElement('div', 'oi33-record-recovery-warning');
    notice.hidden = true;
    notice.setAttribute('role', 'status');
    notice.append(document.createTextNode('评测结果同步暂时中断；无需重复提交，可刷新结果或打开运行详情。'));
    const retry = createElement('button', '', '刷新评测结果');
    retry.type = 'button';
    notice.append(retry);
    root.querySelector('.scratchpad__toolbar')?.after(notice);
    const recovery = createRecordResultRecovery({
        getState: () => store.getState(),
        additionalRecords: () => root.oi33Challenge?.pending() || [],
        isActive: () => root.isConnected && document.body.classList.contains('mode--scratchpad')
            && document.visibilityState !== 'hidden',
        load: async (rid) => {
            const url = recordDetailUrl(rid);
            if (!url) throw new Error('Record URL unavailable');
            const response = await request.get(url, {}, { timeout: 10000 });
            const record = response.rdoc;
            if (record?.uid !== user._id || record?.pid !== problem.docId || record?.domainId !== problem.domainId) {
                throw new Error('Record scope unavailable');
            }
            return { ...record, compilerTexts: record.compilerTexts || [], testCases: record.testCases || [] };
        },
        apply: (rdoc) => store.dispatch({ type: 'SCRATCHPAD_RECORDS_PUSH', payload: { rdoc } }),
        onStalled: (stalled) => { notice.hidden = !stalled; },
    });
    const unsubscribe = store.subscribe(() => recovery.update());
    const resume = () => recovery.retry();
    retry.addEventListener('click', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    const modeObserver = new MutationObserver(() => recovery.update());
    modeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    const dispose = () => {
        unsubscribe(); recovery.dispose(); modeObserver.disconnect(); notice.remove();
        window.removeEventListener('online', resume);
        document.removeEventListener('visibilitychange', resume);
        window.removeEventListener('pagehide', dispose);
    };
    window.addEventListener('pagehide', dispose, { once: true });
    activeResultRecovery = { root, dispose, update: recovery.update };
    recovery.update();
}

function mountProblemTabs(root: ScratchpadRoot, store: ScratchpadStore) {
    const problemContent = root.querySelector<HTMLElement>('.problem-content');
    if (!problemContent || problemContent.dataset.oi33ScratchpadTabs === '1') return;
    problemContent.dataset.oi33ScratchpadTabs = '1';

    const statement = createElement('div', 'oi33-scratchpad-statement');
    while (problemContent.firstChild) statement.append(problemContent.firstChild);

    const tabs = createElement('div', 'oi33-scratchpad-problem-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '题目内容');

    const descriptionButton = createElement('button', 'oi33-scratchpad-problem-tab is-active');
    descriptionButton.type = 'button';
    descriptionButton.setAttribute('role', 'tab');
    descriptionButton.setAttribute('aria-selected', 'true');
    descriptionButton.append(
        createElement('span', 'icon icon-book'),
        document.createTextNode('题目描述'),
    );
    tabs.append(descriptionButton);

    const recordsPanel = createElement('div', 'oi33-scratchpad-records') as RecordsPanel;
    recordsPanel.hidden = true;
    const recordsHeader = createElement('div', 'oi33-scratchpad-records__header');
    recordsHeader.append(
        createElement('div', 'oi33-scratchpad-records__heading', '我的提交'),
        createElement('div', 'oi33-scratchpad-records__hint', '点击记录可在新页面查看完整评测详情'),
    );
    const refresh = createElement('button', 'oi33-scratchpad-records__refresh');
    refresh.type = 'button';
    refresh.append(createElement('span', 'icon icon-refresh'), document.createTextNode('刷新'));
    refresh.addEventListener('click', () => loadScratchpadRecords(store));
    recordsHeader.append(refresh);
    recordsPanel.append(recordsHeader, createElement('div', 'oi33-scratchpad-records__list'));
    recordsPanel.lastElementChild?.setAttribute('data-oi33-record-list', '');

    let recordsButton: HTMLButtonElement | null = null;
    const setActiveTab = (tab: 'description' | 'records') => {
        const showRecords = tab === 'records' && !!recordsButton;
        descriptionButton.classList.toggle('is-active', !showRecords);
        descriptionButton.setAttribute('aria-selected', String(!showRecords));
        recordsButton?.classList.toggle('is-active', showRecords);
        recordsButton?.setAttribute('aria-selected', String(showRecords));
        statement.hidden = showRecords;
        recordsPanel.hidden = !showRecords;
        if (showRecords) {
            renderScratchpadRecords(recordsPanel, store);
            loadScratchpadRecords(store);
        }
    };

    descriptionButton.addEventListener('click', () => setActiveTab('description'));
    if ((window as any).UiContext?.canViewRecord) {
        recordsButton = createElement('button', 'oi33-scratchpad-problem-tab') as HTMLButtonElement;
        recordsButton.type = 'button';
        recordsButton.setAttribute('role', 'tab');
        recordsButton.setAttribute('aria-selected', 'false');
        recordsButton.append(
            createElement('span', 'icon icon-flag'),
            document.createTextNode('提交记录'),
            createElement('span', 'oi33-scratchpad-problem-tab__count'),
        );
        recordsButton.lastElementChild?.setAttribute('data-oi33-record-count', '');
        recordsButton.addEventListener('click', () => setActiveTab('records'));
        tabs.append(recordsButton);
    }

    problemContent.prepend(tabs);
    problemContent.append(statement, recordsPanel);
    renderScratchpadRecords(recordsPanel, store);
    root.oi33ModeObserver?.disconnect();
    root.oi33ModeObserver = new MutationObserver(() => {
        if (!problemContent.isConnected) { root.oi33ModeObserver?.disconnect(); return; }
        if (!document.body.classList.contains('mode--scratchpad')) setActiveTab('description');
    });
    root.oi33ModeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });

    root.oi33Unsubscribe?.();
    root.oi33Unsubscribe = store.subscribe(() => {
        const state = store.getState();
        renderScratchpadRecords(recordsPanel, store);
        if (state.ui?.records?.visible) {
            store.dispatch({
                type: 'SCRATCHPAD_UI_SET_VISIBILITY',
                payload: { uiElement: 'records', visibility: false },
            });
            setActiveTab('records');
        }
    });
}

function dispatchEditorAppearance(store: ScratchpadStore, setting: string, value: unknown) {
    const config = store.getState().ui?.settings?.config;
    if (config && !writeEditorStorage('editor.config', JSON.stringify({ ...config, [setting]: value }))) {
        // Hydro's reducer writes localStorage before returning its state. If
        // that cache is unavailable, keep the existing live config reference
        // current so a later code edit cannot restore the old appearance.
        config[setting] = value;
        (ctx as any).scratchpad?.editor?.updateOptions(config);
        return;
    }
    store.dispatch({ type: 'SCRATCHPAD_SETTING_UPDATE', payload: { setting, value } });
}

function commitEditorSetting(store: ScratchpadStore, customOptions: any, setting: string, value: unknown, sync = true) {
    const liveTheme = customOptions.theme ?? null;
    const stateTheme = store.getState().ui?.settings?.config?.theme ?? null;
    if (setting !== 'theme' && liveTheme !== stateTheme) {
        dispatchEditorAppearance(store, 'theme', liveTheme);
    }
    if (value === null || value === undefined) delete customOptions[setting];
    else customOptions[setting] = value;
    writeEditorStorage('editor.config', JSON.stringify(customOptions));
    dispatchEditorAppearance(store, setting, value);
    if (setting === 'tabSize' && [2, 4, 8].includes(Number(value))) {
        (ctx as any).scratchpad?.editor?.getModel()?.updateOptions({ tabSize: Number(value) });
    }
    if (sync && (setting === 'fontSize' || setting === 'tabSize')) accountSettings?.update({ [setting]: value });
}

async function updateEditorSetting(store: ScratchpadStore, setting: string, value: unknown) {
    const { customOptions } = await loadMonaco([]);
    commitEditorSetting(store, customOptions, setting, value);
}

function isKnownEditorTheme(theme: string) {
    return isEditorTheme(theme);
}

async function getScratchpadMonaco() {
    const scratchpad = (ctx as any).scratchpad;
    if (!scratchpad?.monaco && scratchpad?.load) await scratchpad.load;
    return scratchpad?.monaco || (window as any).monaco;
}

async function configureScratchpadEditor(root: HTMLElement, store: ScratchpadStore) {
    await accountSettingsRestore;
    const scratchpad = (ctx as any).scratchpad;
    if (!scratchpad?.editor && scratchpad?.load) await scratchpad.load;
    const editor = scratchpad?.editor;
    const container = root.querySelector<HTMLElement>('.ScratchpadMonacoEditor');
    if (!editor || configuredScratchpadEditors.has(editor)
        || !container || !root.isConnected || !container.contains(editor.getDomNode())) return;
    const { customOptions, monaco } = await loadMonaco([]);
    if (configuredScratchpadEditors.has(editor)
        || !root.isConnected || !container.contains(editor.getDomNode())) return;
    configuredScratchpadEditors.add(editor);
    editor.updateOptions({
        glyphMargin: false,
        lineNumbersMinChars: 3,
    });
    const restoreTabSize = () => {
        const tabSize = accountSettings?.get().tabSize || store.getState().ui?.settings?.config?.tabSize;
        if ([2, 4, 8].includes(tabSize)) editor.getModel()?.updateOptions({ tabSize });
    };
    restoreTabSize();
    const modelChanged = editor.onDidChangeModel(restoreTabSize);
    editor.onDidDispose(() => {
        modelChanged.dispose();
        // A resumed challenge may open before Hydro measures the sidebar.
        // Recalculate it once the native exit animation has exposed the page.
        if (root.isConnected && !document.body.classList.contains('mode--scratchpad')) {
            $(document.body).trigger('sticky_kit:recalc');
        }
    });
    installEditorWheelZoom(editor, container, monaco.editor.EditorOption.fontSize, (size) => {
        commitEditorSetting(store, customOptions, 'fontSize', size);
        const select = root.querySelector<HTMLSelectElement>('[data-oi33-editor-font-size]');
        if (select) select.value = String(size);
    });
    installTimedChallenge(root, container, editor, store, (window as any).UserContext, (window as any).UiContext,
        () => activeResultRecovery?.update());
}

async function applyEditorTheme(store: ScratchpadStore, theme: string, sync = true, current = () => true) {
    const monaco = await getScratchpadMonaco();
    if (!monaco?.editor || !isKnownEditorTheme(theme)) throw new Error('编辑器主题不可用');

    const customLabel = CUSTOM_EDITOR_THEMES[theme];
    if (customLabel && !loadedEditorThemes.has(theme)) {
        const cdnPrefix = (window as any).UiContext?.cdn_prefix || '/';
        const response = await fetch(`${cdnPrefix}monaco/themes/${encodeURIComponent(customLabel)}.json`);
        if (!response.ok) throw new Error(`主题资源加载失败 (${response.status})`);
        monaco.editor.defineTheme(theme, await response.json());
        loadedEditorThemes.add(theme);
    }

    const { customOptions } = await loadMonaco([]);
    if (!current()) return;
    writeEditorStorage(EDITOR_THEME_STORAGE_KEY, theme);
    commitEditorSetting(store, customOptions, 'theme', customLabel ? theme : null, false);
    monaco.editor.setTheme(theme);
    if (sync) accountSettings?.update({ theme });
}

function mountEditorSettings(toolbar: HTMLElement, store: ScratchpadStore) {
    const languageItem = toolbar.querySelector<HTMLDivElement>('.scratchpad__toolbar__item:has(> select)');
    languageItem?.classList.add('oi33-scratchpad-toolbar__language');
    toolbar.querySelectorAll<HTMLButtonElement>('.scratchpad__toolbar__button').forEach((button) => {
        const label = (button.textContent || '').trim();
        const hotkey = button.dataset.globalHotkey;
        if (hotkey === 'alt+p' || button.matches('.scratchpad__toolbar__pretest')) {
            // Keep React-owned controls as request/capability adapters, not UI.
            // Hydro skips hidden hotkeys; the visible bottom button owns F9.
            button.classList.add('oi33-scratchpad-toolbar__legacy-toggle');
            button.hidden = true;
            button.tabIndex = -1;
            button.setAttribute('aria-hidden', 'true');
            button.removeAttribute('data-tooltip');
        } else if (hotkey === 'alt+r' || label === '评测记录' || label === 'Records') {
            button.classList.add('oi33-scratchpad-toolbar__legacy-toggle');
        } else if (hotkey === 'f10') {
            // The rightmost action's native tooltip must open toward the editor.
            button.dataset.tooltipPos = 'top right';
        }
    });
    toolbar.querySelector('.scratchpad__toolbar__split')?.classList.add('oi33-scratchpad-toolbar__legacy-toggle');
    if (toolbar.querySelector('[data-oi33-editor-settings]')) return;

    const wrap = createElement('div', 'oi33-scratchpad-settings');
    wrap.setAttribute('data-oi33-editor-settings', '');
    const button = createElement('button', 'oi33-scratchpad-settings__button');
    button.type = 'button';
    button.setAttribute('aria-label', '编辑器设置');
    button.setAttribute('aria-expanded', 'false');
    button.title = '编辑器设置';
    button.append(createElement('span', 'icon icon-settings'));

    const popover = createElement('div', 'oi33-scratchpad-settings__popover');
    popover.hidden = true;
    const title = createElement('div', 'oi33-scratchpad-settings__title', '编辑器设置');
    const fontLabel = createElement('label', 'oi33-scratchpad-settings__field');
    fontLabel.append(createElement('span', '', '字号大小'));
    const fontSelect = createElement('select', 'select') as HTMLSelectElement;
    fontSelect.setAttribute('data-oi33-editor-font-size', '');
    fontSelect.title = `Ctrl + 鼠标滚轮调整字号（${EDITOR_FONT_MIN}–${EDITOR_FONT_MAX}px）`;
    for (let fontSize = EDITOR_FONT_MIN; fontSize <= EDITOR_FONT_MAX; fontSize += 1) {
        const option = createElement('option') as HTMLOptionElement;
        option.value = String(fontSize);
        option.textContent = `${fontSize}px`;
        fontSelect.append(option);
    }
    fontSelect.value = String(store.getState().ui?.settings?.config?.fontSize || 14);
    fontSelect.addEventListener('change', () => void updateEditorSetting(store, 'fontSize', Number(fontSelect.value)));
    fontLabel.append(fontSelect);

    const tabLabel = createElement('label', 'oi33-scratchpad-settings__field');
    tabLabel.append(createElement('span', '', 'Tab 宽度'));
    const tabSelect = createElement('select', 'select') as HTMLSelectElement;
    tabSelect.setAttribute('data-oi33-editor-tab-size', '');
    [2, 4, 8].forEach((tabSize) => {
        const option = createElement('option') as HTMLOptionElement;
        option.value = String(tabSize);
        option.textContent = `${tabSize} 空格`;
        tabSelect.append(option);
    });
    tabSelect.value = String(store.getState().ui?.settings?.config?.tabSize || 4);
    tabSelect.addEventListener('change', () => void updateEditorSetting(store, 'tabSize', Number(tabSelect.value)));
    tabLabel.append(tabSelect);

    const themeLabel = createElement('label', 'oi33-scratchpad-settings__field oi33-scratchpad-settings__field--theme');
    themeLabel.append(createElement('span', '', '编辑器主题'));
    const themeSelect = createElement('select', 'select') as HTMLSelectElement;
    themeSelect.setAttribute('data-oi33-editor-theme', '');
    const builtinGroup = createElement('optgroup') as HTMLOptGroupElement;
    builtinGroup.label = '基础主题';
    BUILTIN_EDITOR_THEMES.forEach(([id, label]) => {
        const option = createElement('option') as HTMLOptionElement;
        option.value = id;
        option.textContent = label;
        builtinGroup.append(option);
    });
    const customGroup = createElement('optgroup') as HTMLOptGroupElement;
    customGroup.label = '更多主题';
    Object.entries(CUSTOM_EDITOR_THEMES).forEach(([id, label]) => {
        const option = createElement('option') as HTMLOptionElement;
        option.value = id;
        option.textContent = label;
        customGroup.append(option);
    });
    themeSelect.append(builtinGroup, customGroup);
    const storedTheme = readEditorStorage(EDITOR_THEME_STORAGE_KEY);
    const configTheme = store.getState().ui?.settings?.config?.theme;
    const darkInterface = document.documentElement.classList.contains('theme--dark')
        || document.body.classList.contains('theme--dark')
        || document.documentElement.dataset.mantineColorScheme === 'dark';
    const defaultTheme = darkInterface ? 'vs-dark' : 'vs';
    const initialTheme = isKnownEditorTheme(storedTheme || '')
        ? storedTheme!
        : (isKnownEditorTheme(configTheme) ? configTheme : defaultTheme);
    themeSelect.value = initialTheme;
    themeSelect.addEventListener('change', async () => {
        const previousTheme = readEditorStorage(EDITOR_THEME_STORAGE_KEY) || initialTheme;
        themeSelect.disabled = true;
        try {
            await applyEditorTheme(store, themeSelect.value);
        } catch (error) {
            themeSelect.value = previousTheme;
            Notification.error(error instanceof Error ? error.message : '编辑器主题加载失败');
        } finally {
            themeSelect.disabled = false;
        }
    });
    themeLabel.append(themeSelect);
    const syncStatus = createElement('button', 'oi33-scratchpad-settings__sync');
    syncStatus.type = 'button';
    syncStatus.setAttribute('data-editor-sync-status', '');
    syncStatus.setAttribute('aria-live', 'polite');
    syncStatus.addEventListener('click', async () => {
        await accountSettings?.flush();
        accountSettingsUpdateUi();
    });
    popover.append(title, fontLabel, tabLabel, themeLabel, syncStatus);
    wrap.append(button, popover);
    toolbar.append(wrap);

    initializeAccountSettings(toolbar, store);
    displaySettingsSyncStatus();
    themeSelect.disabled = true;
    (accountSettings ? accountSettingsRestore : applyEditorTheme(store, initialTheme, false))
        .catch((error) => {
            Notification.error(error instanceof Error ? error.message : '编辑器主题加载失败');
        })
        .finally(() => { themeSelect.disabled = false; });

    button.addEventListener('click', (event) => {
        event.stopPropagation();
        popover.hidden = !popover.hidden;
        button.setAttribute('aria-expanded', String(!popover.hidden));
    });
    popover.addEventListener('click', (event) => event.stopPropagation());
    document.addEventListener('click', () => {
        if (popover.hidden) return;
        popover.hidden = true;
        button.setAttribute('aria-expanded', 'false');
    });
}

function installScratchpadObserver(root: HTMLElement, store: ScratchpadStore) {
    if (root.dataset.oi33Observer === '1') return;
    root.dataset.oi33Observer = '1';
    const observer = new MutationObserver(() => {
        const toolbar = root.querySelector<HTMLElement>('.scratchpad__toolbar');
        if (toolbar) mountEditorSettings(toolbar, store);
        // On re-entry Hydro's singleton may still reference the disposed editor
        // until the asynchronously created replacement has mounted its DOM.
        void configureScratchpadEditor(root, store);
        (root as ScratchpadRoot).oi33Pretest?.mount();
    });
    observer.observe(root, { childList: true, subtree: true });
}

function installPretestFlow(root: ScratchpadRoot, store: ScratchpadStore) {
    if (root.dataset.oi33PretestFlow === '1') return;
    root.dataset.oi33PretestFlow = '1';
    const feedback = installPretestFeedback(root, store, recordDetailUrl);
    root.oi33Pretest = feedback;

    root.addEventListener('click', (event) => {
        if ((event.target as Element | null)?.closest('.scratchpad-fill-button')) {
            feedback.rememberInput();
            window.setTimeout(() => {
                feedback.filledSample();
                store.dispatch({
                    type: 'SCRATCHPAD_UI_SET_VISIBILITY',
                    payload: { uiElement: 'pretest', visibility: true },
                });
            });
        }
        const button = (event.target as Element | null)?.closest<HTMLButtonElement>('.scratchpad__toolbar__pretest');
        if (!button || button.classList.contains('disabled')) return;
        const state = store.getState();
        if (state.ui?.isPosting || state.ui?.pretestWaitSec > 0 || state.pretest?.isRunning) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!String(state.editor?.code || '').trim()) {
            Notification.error('请先输入代码，再运行自测。');
            (ctx as any).scratchpad?.editor?.focus();
            return;
        }
        store.dispatch({
            type: 'SCRATCHPAD_UI_SET_VISIBILITY',
            payload: { uiElement: 'pretest', visibility: true },
        });
        feedback.autofill();
        const latest = store.getState();
        const snapshot = feedback.start(latest.pretest.input);
        const pretestRequest = request.post((window as any).UiContext.postSubmitUrl, {
            lang: latest.editor.lang,
            code: latest.editor.code,
            input: [latest.pretest.input],
            pretest: true,
        }).then((result: any) => {
            feedback.bindRecord(snapshot, String(result.rid));
            return result;
        }).catch((error: unknown) => {
            feedback.fail(snapshot, error);
            throw error;
        });
        store.dispatch({
            type: 'SCRATCHPAD_POST_PRETEST',
            payload: pretestRequest,
        });
    }, true);
}

function finishScratchpadWorkbench(root: ScratchpadRoot, toolbar: HTMLElement, store: ScratchpadStore) {
    if (!root.isConnected) return;
    root.querySelectorAll<HTMLElement>('.problem-content').forEach(installSampleActions);
    root.classList.add('oi33-scratchpad-ready');
    removeLegacyScratchpadRail(root, store);
    if (root.dataset.oi33ScratchpadInitialized !== '1') {
        root.dataset.oi33ScratchpadInitialized = '1';
        store.dispatch({
            type: 'SCRATCHPAD_UI_SET_VISIBILITY',
            payload: { uiElement: 'records', visibility: false },
        });
    }
    if (!store.getState().ui?.pretest?.visible) {
        store.dispatch({
            type: 'SCRATCHPAD_UI_SET_VISIBILITY',
            payload: { uiElement: 'pretest', visibility: true },
        });
    }
    mountProblemTabs(root, store);
    mountEditorSettings(toolbar, store);
    void configureScratchpadEditor(root, store);
    installPretestFlow(root, store);
    installRecordResultRecovery(root, store);
    installScratchpadObserver(root, store);
}

function mountScratchpadWorkbench() {
    const root = document.querySelector<ScratchpadRoot>('#scratchpad');
    const toolbar = root?.querySelector<HTMLElement>('.scratchpad__toolbar');
    const store = getScratchpadStore();
    if (!root || !toolbar || !store) return false;

    if (root.dataset.oi33WorkbenchBooting === '1') return true;
    root.dataset.oi33WorkbenchBooting = '1';
    void installEditorDraftGuard(root, store, (window as any).UserContext, (window as any).UiContext).then(() => {
        delete root.dataset.oi33WorkbenchBooting;
        finishScratchpadWorkbench(root, toolbar, store);
    });
    return true;
}

function scheduleScratchpadWorkbench() {
    let attempts = 0;
    const mount = () => {
        if (mountScratchpadWorkbench() || attempts >= 40) return;
        attempts += 1;
        window.setTimeout(mount, 50);
    };
    window.setTimeout(mount);
}

function markClosestItem(element: Element | null, className: string) {
    element?.closest<HTMLElement>('.menu__item')?.classList.add(className);
}

function enhanceActionMenu(root: HTMLElement) {
    root.querySelectorAll<HTMLOListElement>('.section--problem-sidebar ol.menu').forEach((menu) => {
        menu.classList.add('oi33-problem-actions');

        const scratchpad = menu.querySelector<HTMLAnchorElement>('[name="problem-sidebar__open-scratchpad"]');
        const links = Array.from(menu.querySelectorAll<HTMLAnchorElement>('.menu__item > a.menu__link'));
        const directAction = links.find((link) => link.closest('.scratchpad--hide') && link.querySelector('.icon-send'))
            || links.find((link) => link.querySelector('.icon-send'));

        if (scratchpad) {
            scratchpad.classList.add('oi33-problem-action__link');
            markClosestItem(scratchpad, 'oi33-problem-action--primary');
            installChallengeEntry(scratchpad, (window as any).UserContext, (window as any).UiContext);
        }
        if (directAction) {
            directAction.classList.add('oi33-problem-action__link');
            markClosestItem(directAction, scratchpad
                ? 'oi33-problem-action--secondary'
                : 'oi33-problem-action--primary');
        }

        menu.querySelectorAll<HTMLElement>([
            '[name="problem-sidebar__rejudge"]',
            '[name="problem-sidebar__download"]',
            '.icon-edit',
            '.icon-settings',
            '.oi33-ai-summary-item',
        ].join(',')).forEach((element) => markClosestItem(element, 'oi33-problem-action--utility'));
    });
}

function mountProblemWorkbench() {
    if (activeResultRecovery && !activeResultRecovery.root.isConnected) {
        activeResultRecovery.dispose();
        activeResultRecovery = undefined;
    }
    document.querySelectorAll<HTMLElement>('.problem-content').forEach(installSampleActions);
    document.querySelectorAll<HTMLElement>('[data-oi33-problem-workbench]').forEach((root) => {
        root.dataset.oi33WorkbenchMounted = '1';
        enhanceActionMenu(root);
    });
}

let contentHookInstalled = false;
addPage(new NamedPage(problemPages, () => {
    mountProblemWorkbench();
    scheduleScratchpadWorkbench();
    if (contentHookInstalled) return;
    contentHookInstalled = true;
    $(document).on('click.oi33ProblemWorkbench', '[name="problem-sidebar__open-scratchpad"]', () => {
        scheduleScratchpadWorkbench();
    });
    $(document).on('vjContentNew.oi33ProblemWorkbench', () => {
        mountProblemWorkbench();
        scheduleScratchpadWorkbench();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') void accountSettings?.flush();
    });
    window.addEventListener('pagehide', () => void accountSettings?.flush());
}));
