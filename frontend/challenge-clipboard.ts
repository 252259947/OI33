// The clipboard lives only for this attempt. Never import the OS clipboard or
// the contents of the sample/test input into the student's code.
type Range = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
type Editor = {
    getModel(): {
        getLineContent(line: number): string;
        getLineCount(): number;
        getValueInRange(range: Range): string;
    } | null;
    getSelections(): Range[] | null;
    hasTextFocus(): boolean;
    pushUndoStop(): void;
    executeEdits(source: string, edits: { range: Range; text: string; forceMoveMarkers: boolean }[]): boolean;
    trigger(source: string, handler: string, payload: unknown): void;
};

function isEmpty(range: Range) {
    return range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn;
}

function edit(editor: Editor, ranges: Range[], values: string[]) {
    editor.pushUndoStop();
    editor.executeEdits('oi33.challenge', ranges.map((range, i) => ({
        range, text: values[i], forceMoveMarkers: true,
    })));
    editor.pushUndoStop();
}

export function installChallengeClipboard(container: HTMLElement, editor: Editor, blocked: () => void) {
    let copied: string[] = [];
    let wholeLines = false;
    const scratchpad = container.closest('#scratchpad');
    // Manual test data has a separate clipboard. The sample button can
    // still populate it but it cannot become a source for the code editor.
    const testCopies = new WeakMap<HTMLTextAreaElement, string>();
    function testInput(event: Event) {
        const input = event.target;
        return input instanceof HTMLTextAreaElement && input.matches('.oi33-pretest-feedback__input, .scratchpad__data-input')
            && scratchpad?.contains(input) ? input : null;
    }
    function transferTest(input: HTMLTextAreaElement, paste: boolean, cut: boolean) {
        if (!paste) {
            const text = input.value.slice(input.selectionStart, input.selectionEnd);
            if (!text) return;
            testCopies.set(input, text);
            if (!cut) return;
        }
        const replacement = cut ? '' : testCopies.get(input);
        if (replacement == null) return blocked();
        input.setRangeText(replacement, input.selectionStart, input.selectionEnd, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const copy = (cut: boolean) => {
        const model = editor.getModel();
        const selections = editor.getSelections();
        if (!model || !selections?.length) return;
        wholeLines = selections.every(isEmpty);
        // Preserve Monaco's copy-current-line behavior with no selection.
        const ranges = wholeLines ? Array.from(new Set(selections.map((s) => s.startLineNumber)), (line) => {
            const last = line === model.getLineCount();
            return { startLineNumber: line, startColumn: 1, endLineNumber: last ? line : line + 1,
                endColumn: last ? model.getLineContent(line).length + 1 : 1 };
        }) : selections;
        copied = ranges.map((range) => wholeLines
            ? model.getLineContent(range.startLineNumber) + '\n' : model.getValueInRange(range));
        if (cut) edit(editor, ranges, ranges.map(() => ''));
    };
    const paste = () => {
        const selections = editor.getSelections();
        if (!copied.length || !selections?.length) return blocked();
        const ranges = selections.map((range) => wholeLines && isEmpty(range)
            ? { startLineNumber: range.startLineNumber, endLineNumber: range.startLineNumber,
                startColumn: 1, endColumn: 1 } : range);
        if (ranges.length === copied.length) return edit(editor, ranges, copied);
        const joined = copied.join(wholeLines ? '' : '\n');
        edit(editor, ranges, ranges.map(() => joined));
    };

    const stop = (event: Event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    const contains = (event: Event) => event.target instanceof Node && container.contains(event.target);
    const onKey = (event: KeyboardEvent) => {
        if (event.isComposing || event.altKey) return;
        const key = event.key.toLowerCase();
        const modifier = event.ctrlKey || event.metaKey;
        const isPaste = (modifier && key === 'v') || (event.shiftKey && key === 'insert');
        const isCopy = modifier && (key === 'c' || key === 'insert');
        const isCut = modifier && key === 'x';
        if (!isCopy && !isCut && !isPaste) return;
        const input = testInput(event);
        if (input) {
            stop(event);
            transferTest(input, isPaste, isCut);
            return;
        }
        if (!contains(event)) return;
        if (!editor.hasTextFocus()) {
            if (isPaste) { stop(event); blocked(); }
            return;
        }
        stop(event);
        if (isPaste) paste();
        else copy(isCut);
    };
    const onTransfer = (event: Event) => {
        const input = testInput(event);
        if (!contains(event) && !input) return;
        if (event.type === 'beforeinput' && !/^insertFrom(Paste|Drop|Yank)/i.test((event as InputEvent).inputType)) return;
        if (event.type === 'copy' || event.type === 'cut') {
            if (input) {
                stop(event);
                return transferTest(input, false, event.type === 'cut');
            }
            if (!editor.hasTextFocus()) return;
            stop(event);
            copy(event.type === 'cut');
            return;
        }
        stop(event);
        if (event.type === 'dragover' || event.type === 'dragenter') {
            const transfer = (event as DragEvent).dataTransfer;
            if (transfer) transfer.dropEffect = 'none';
        } else blocked();
    };

    // Monaco's command palette also has an asynchronous clipboard fallback
    // which can call trigger("keyboard", "paste", ...) without a DOM paste.
    const original = editor.trigger;
    const guarded: Editor['trigger'] = function (source, handler, payload) {
        if (handler === 'paste' || handler === 'editor.action.clipboardPasteAction') return blocked();
        return original.call(editor, source, handler, payload);
    };
    editor.trigger = guarded;
    const events = ['paste', 'beforeinput', 'copy', 'cut', 'dragenter', 'dragover', 'drop'];
    window.addEventListener('keydown', onKey, true);
    for (const name of events) window.addEventListener(name, onTransfer, true);
    return () => {
        window.removeEventListener('keydown', onKey, true);
        for (const name of events) window.removeEventListener(name, onTransfer, true);
        if (editor.trigger === guarded) editor.trigger = original;
        copied = [];
    };
}
