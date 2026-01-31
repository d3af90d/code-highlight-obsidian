import { Decoration, DecorationSet, EditorView, PluginValue, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { App, Plugin, Editor, MarkdownView, Notice, PluginSettingTab, Setting } from 'obsidian';
import { RangeSetBuilder, ChangeSpec, Transaction, Compartment } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";

/* ================================================================================
 *                                   PLUGIN
 * ================================================================================ */

export default class CodeHighlightPlugin extends Plugin {

    settings: CodeHighlightSettings;
    private highlighterCompartment = new Compartment();
    private markerHidingCompartment = new Compartment();

/* ======================================
 *                         LOAD
 * ====================================== */

    async onload() {

/* ================
 *    SETTINGS
 * ================ */

        await this.loadSettings();
        this.addSettingTab(new CodeHighlightSettingTab(this.app, this));

/* ================
 * EDITOR EXTENSIONS
 * ================ */

        // Register extensions to apply visual effects to obsidian editing mode
        this.registerEditorExtension([
            this.highlighterCompartment.of(createHighlighterExtension(this.settings)),
            this.markerHidingCompartment.of(createMarkerHidingExtension(this.settings))
        ]);

/* ================
 * MARKDOWN POST PROCESSOR
 * ================ */

        this.registerMarkdownPostProcessor((el) => {
            const codeBlocks = el.findAll('code');
            codeBlocks.forEach((block) => {
                const html = block.innerHTML;
                if (!html.includes(this.settings.openMarkers)) return;

                const regex = createHighlightRegex(this.settings);
                block.innerHTML = html.replace(
                    regex,
                    `<span class="highlighted-code-d3af90d">$1</span>`
                );
            });
        });

/* ================
 *      COMMAND
/* ================ */

        this.addCommand({
            id: "toggle-code-highlight",
            name: "Toggle highlight in the selected code",
            editorCallback: (editor: Editor) => this.toggleHighlightOnSelection(editor)
        });

/* ================
 *    MOUSE MENU
/* ================ */

        this.registerEvent(
            this.app.workspace.on("editor-menu", (menu, editor, view) => {
                if (!view.file) return;

                menu.addItem(item => {
                    item
                        .setTitle("Toggle code highlight")
                        .setIcon("highlighter")
                        .onClick(() => {
                            this.toggleHighlightOnSelection(editor)
                        });
                });
            })
        );
    }

/* ======================================
 *                         UNLOAD
 * ====================================== */

    onunload() {
        // Politely clean up the css properties created with JS in the applyHighlightStyles() function
        document.documentElement.style.removeProperty("--highlight-bg-d3af90d");
        document.documentElement.style.removeProperty("--highlight-fg-d3af90d");
    }

/* ======================================
 *                 LOAD / SAVE SETTINGS
 * ====================================== */

    async loadSettings() {
        this.settings = Object.assign(
            {},
            DEFAULT_SETTINGS,
            await this.loadData() as Partial<CodeHighlightSettings>
        );
        this.refreshHighlightStyle();
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.app.workspace.updateOptions();
        this.refreshHighlightStyle();

        // Apply updated CM extensions to every currently open markdown editor
        this.app.workspace.iterateAllLeaves(leaf => {
            const view = leaf.view;
            if (view instanceof MarkdownView) {
                const cm = (view.editor as any)?.cm;
                if (!cm) return;

                cm.dispatch({
                    effects: [
                        this.highlighterCompartment.reconfigure(createHighlighterExtension(this.settings)),
                        this.markerHidingCompartment.reconfigure(createMarkerHidingExtension(this.settings)),
                    ]
                });
            }
        });
    }

/* ======================================
 *                 UPDATE COLORS
 * ====================================== */

    refreshHighlightStyle() {
        const { highlightBg, highlightFg, highlightOpacity } = this.settings;

        document.documentElement.style.setProperty(
            "--highlight-bg-d3af90d",
            hexToRgba(highlightBg, highlightOpacity)
        );

        document.documentElement.style.setProperty(
            "--highlight-fg-d3af90d",
            highlightFg
        );
    }

/* ======================================
 *             TOGGLE HIGHLIGHTS FUNCTION
 * ====================================== */

    toggleHighlightOnSelection(editor: Editor) {
        let selection = editor.getSelection()
        if (selection.length == 0) return;

/* ================
 *  REMOVE DELIMITERS
/* ================ */

        // If the selected lines contains at least one correctly defined highlight,
        // the functions removes all paired OPEN/CLOSE_PATTERNs in the selection,
        // and returns.
        const highlightRegex = createHighlightRegex(this.settings);
        if (highlightRegex.test(selection)) {
            editor.replaceSelection(
                selection.replace(highlightRegex, "$1")
            );
            return;
        }

/* ================
 *  SELECTION CHECKS
/* ================ */

        // If the selected lines do not contain any highlights,
        // the function highlights to the whole selection, line by line.

        // @ts-expect-error: Obsidian internal
        const cm: EditorView | undefined = editor.cm;
        if (!cm) return;

        const changes: ChangeSpec[] = [];
        let from = editor.getCursor("from");
        let to = editor.getCursor("to");

        // If the start of the selection is at the end of the line,
        // move it at the start of the next non-empty line of the selection
        if (from.ch === editor.getLine(from.line).length && from.line < to.line) {
            do {
                from = {
                    ch: 0,
                    line: from.line + 1,
                }
            } while (editor.getLine(from.line).length === 0 && from.line < to.line);
        }

        // If the end of the selection is at the start of the line,
        // move it at the end of the previous non-empty line of the selection
        if (to.ch === 0 && to.line > from.line) {
            do {
                to = {
                    ch: editor.getLine(to.line - 1).length,
                    line: to.line - 1,
                }
            } while (editor.getLine(to.line).length === 0 && to.line > from.line);
        }

        // Check if the selection is inside a single code block
        //
        const selectionStart = editor.posToOffset({
            line: from.line,
            ch: from.ch,
        })

        const selectionEnd = editor.posToOffset({
            line: to.line,
            ch: to.ch,
        })

        if (selectionEnd - selectionStart === 0) return;

        const codeBlockRegex = /```[^\n]*\n[\s\S]*?\n```/g;
        let isSelectionInsideSingleCodeBlock = false;
        let match: RegExpExecArray | null;

        // Iterate over each code block (```) to check for selection
        while ((match = codeBlockRegex.exec(editor.getValue())) !== null) {
            const blockStart = match.index + 3; // Exclude backticks from the selection
            const blockEnd = blockStart + match[0].length - 3;

            // Check that both selection endpoints are inside the same block
            if (selectionStart >= blockStart && selectionEnd <= blockEnd) {
                isSelectionInsideSingleCodeBlock = true;
            }
        }

        if (! isSelectionInsideSingleCodeBlock) {
            new Notice("Selection must be inside a single code block");
            return;
        }

/* ================
 *  INSERT DELIMITERS
/* ================ */

        let firstCharIdx : number;
        let endingCol : number;
        let startingCol = from.ch;

        for(let currLineIdx = from.line ; currLineIdx <= to.line; currLineIdx++) {
            firstCharIdx = firstNonWhitespaceCh(editor.getLine(currLineIdx))
            startingCol = startingCol >= firstCharIdx ? startingCol : firstCharIdx;
            endingCol = currLineIdx === to.line ? to.ch : editor.getLine(currLineIdx).length;

            if (startingCol < endingCol) {
                changes.push({
                    from: editor.posToOffset({
                        line: currLineIdx,
                        ch: startingCol
                    }),
                    insert: this.settings.openMarkers,
                });

                changes.push({
                    from: editor.posToOffset({
                        line: currLineIdx,
                        ch: endingCol
                    }),
                    insert: this.settings.closeMarkers,
                });
            }

            startingCol = 0;
        }

        // Apply all changes in a single Code Mirror transaction so that
        // the user can undo all the changes at once, if needed
        cm.dispatch({
            changes,
            annotations: Transaction.userEvent.of("input")
        });
    };
};

/* ================================================================================
 *                               EDITOR EXTENSIONS
 * ================================================================================ */

/* ======================================
 *          HIGHLIGHT EFFECT EXTENSION
 * ====================================== */

function createHighlighterExtension(settings: CodeHighlightSettings) {

    class CodeHighlighter implements PluginValue {
        highlightingDecorations: DecorationSet;
        private highlightRegex = createHighlightRegex(settings);

        constructor(view: EditorView) {
            this.highlightingDecorations = this.buildHighlightDecorations(view);
        }

        update(update: ViewUpdate) {
            if (update.docChanged || update.viewportChanged) {
                this.highlightingDecorations = this.buildHighlightDecorations(update.view);
            }
        }

        buildHighlightDecorations(view: EditorView): DecorationSet {
            const builder = new RangeSetBuilder<Decoration>();

            for (const { from, to } of view.visibleRanges) {
                syntaxTree(view.state).iterate({
                    from,
                    to,
                    enter: (node) => {
                        if (! node.type.name.includes("HyperMD-codeblock")) return;

                        const codeBlockText = view.state.doc.sliceString(node.from, node.to);

                        let highlightMatch: RegExpExecArray | null;
                        while ((highlightMatch = this.highlightRegex.exec(codeBlockText)) !== null) {
                            const matchStart = node.from + highlightMatch.index;

                            // Skip and do NOT highlight markers
                            const highlightStart = matchStart + settings.openMarkers.length;
                            const highlightEnd = matchStart + highlightMatch[0].length - settings.closeMarkers.length;

                            builder.add(
                                highlightStart,
                                highlightEnd,
                                Decoration.mark({ class: "highlighted-code-d3af90d" })
                            );
                        }
                    }
                });
            }

            return builder.finish();
        }
        destroy() {}
    }

    return ViewPlugin.fromClass(
        CodeHighlighter,
        {decorations: v => v.highlightingDecorations}
    )
}

/* ======================================
 *          HIDE DELIMITERS EXTENSION
 * ====================================== */

function createMarkerHidingExtension(settings: CodeHighlightSettings) {

    class MarkerHiding implements PluginValue {
        hidingDecorations: DecorationSet;
        private highlightRegex = createHighlightRegex(settings);

        constructor(view: EditorView) {
            this.hidingDecorations = this.buildHidingDecorations(view);
        }

        update(update: ViewUpdate) {
            if (update.selectionSet || update.viewportChanged) {
                this.hidingDecorations = this.buildHidingDecorations(update.view);
            }
        }

        buildHidingDecorations(view: EditorView): DecorationSet {
            const builder = new RangeSetBuilder<Decoration>();
            const cursorPos = view.state.selection.main.head;

            for (const { from, to } of view.visibleRanges) {
                syntaxTree(view.state).iterate({
                    from,
                    to,
                    enter: (node) => {
                        if (! node.type.name.includes("HyperMD-codeblock")) return;

                        const codeblockText = view.state.doc.sliceString(node.from, node.to);

                        let highlightMatch: RegExpExecArray | null;
                        while ((highlightMatch = this.highlightRegex.exec(codeblockText)) !== null) {
                            const matchStart = node.from + highlightMatch.index;
                            const matchEnd = matchStart + highlightMatch[0].length;

                            // Hide delimiters when cursor is outside the highlighted code
                            // The order in which decoration are applied matters. Add decorations
                            // sequentially based on their location in the text file.
                            const cursorInsideMatch = cursorPos >= matchStart && cursorPos <= matchEnd;
                            if (!cursorInsideMatch) {
                                builder.add(
                                    matchStart,
                                    matchStart + settings.openMarkers.length,
                                    Decoration.mark({class: "hidden-marker-d3af90d"})
                                );
                                builder.add(
                                    matchEnd - settings.closeMarkers.length,
                                    matchEnd,
                                    Decoration.mark({class: "hidden-marker-d3af90d"})
                                );
                            }
                        }
                    }
                })
            }
            return builder.finish();
        }

        destroy() {}
    }

    return ViewPlugin.fromClass(
        MarkerHiding,
        {decorations: v => v.hidingDecorations}
    )
}

/* ================================================================================
 *                                PLUGIN SETTINGS
 * ================================================================================ */

interface CodeHighlightSettings {
    openMarkers: string;
    closeMarkers: string;
    highlightBg: string;
    highlightFg: string;
    highlightOpacity: number;
}

/* ======================================
 *               DEFAULT SETTINGS
 * ====================================== */

const DEFAULT_SETTINGS: CodeHighlightSettings = {
    openMarkers: "$${{",
    closeMarkers: "}}$$",
    highlightBg: "#ffff00",
    highlightFg: "#000000",
    highlightOpacity: 100,
}

/* ======================================
 *               SETTINGS TAB
 * ====================================== */

class CodeHighlightSettingTab extends PluginSettingTab {
    private plugin: CodeHighlightPlugin;
    private highlightPreviewEl!: HTMLDivElement;

    constructor(app: App, plugin: CodeHighlightPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    updatePreview() {
        const previewBg = hexToRgba(
            this.plugin.settings.highlightBg,
            this.plugin.settings.highlightOpacity
        );
        this.highlightPreviewEl.style.backgroundColor = previewBg;
        this.highlightPreviewEl.style.color = this.plugin.settings.highlightFg;
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        this.highlightPreviewEl = containerEl.createDiv({
            cls: "settings-preview-d3af90d",
            text: "The quick brown fox jumps over the lazy dog"
        })
        this.updatePreview();

        new Setting(containerEl)
            .setName('Highlight start markers')
            .addText(text => text
                .setPlaceholder(this.plugin.settings.openMarkers)
                .setValue(this.plugin.settings.openMarkers)
                .onChange(async (value) => {
                    this.plugin.settings.openMarkers = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Highlight end markers')
            .addText(text => text
                .setPlaceholder(this.plugin.settings.closeMarkers)
                .setValue(this.plugin.settings.closeMarkers)
                .onChange(async (value) => {
                    this.plugin.settings.closeMarkers = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName("Highlight background color")
            .addColorPicker(picker =>
                picker
                .setValue(this.plugin.settings.highlightBg)
                .onChange(async (value) => {
                    this.plugin.settings.highlightBg = value;
                    this.updatePreview();
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .setName("Highlight foreground color")
            .addColorPicker(picker =>
                picker
                .setValue(this.plugin.settings.highlightFg)
                .onChange(async (value) => {
                    this.plugin.settings.highlightFg = value;
                    this.updatePreview();
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .setName("Highlight opacity")
            .addSlider(slider =>
                slider
                .setLimits(0, 100, 1)
                .setValue(this.plugin.settings.highlightOpacity)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.highlightOpacity = value;
                    this.updatePreview();
                    await this.plugin.saveSettings();
                })
            );

        new Setting(containerEl)
            .then(setting => {
                setting.controlEl.empty();
                setting.controlEl.appendChild(this.highlightPreviewEl);
            });
    }
}

/* ================================================================================
 *                                   UTILS
 * ================================================================================ */

function createHighlightRegex(settings: CodeHighlightSettings): RegExp {
    return new RegExp(
        `${escapeForRegex(settings.openMarkers)}([\\s\\S]*?)${escapeForRegex(settings.closeMarkers)}`,
        "g"
    );
}

function escapeForRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hexToRgba(hex: string, opacityPercent: number): string {
    const alpha = opacityPercent / 100;
    const h = hex.replace("#", "");
    const r = parseInt(h.substring(0, 2), 16);
    const g = parseInt(h.substring(2, 4), 16);
    const b = parseInt(h.substring(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function firstNonWhitespaceCh(line: string): number {
    const match = line.match(/\S/);
    return match ? match.index! : line.length;
}
