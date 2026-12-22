// CodeMirror 6 编辑器入口：Obsidian 式 Live Preview + 快捷键。
// esbuild 打包成插件本地 chunk（client.cm.js），由 client.js 通过 require.async 加载。
import { EditorSelection, EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration, EditorView, ViewPlugin, WidgetType, drawSelection, keymap, placeholder as cmPlaceholder,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage, insertNewlineContinueMarkup, deleteMarkupBackward } from '@codemirror/lang-markdown';
import { syntaxTree, syntaxHighlighting, HighlightStyle, indentUnit } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { tags } from '@lezer/highlight';

/* --------------------------------------------------------------- 装饰 */

const MARK_CLASS = {
  StrongEmphasis: 'cm-lp-strong',
  Emphasis: 'cm-lp-em',
  InlineCode: 'cm-lp-code',
  Strikethrough: 'cm-lp-del',
};

const hidden = Decoration.replace({});
const markCache = new Map();
const lineCache = new Map();
const markClass = (name) => {
  if (!markCache.has(name)) markCache.set(name, Decoration.mark({ class: name }));
  return markCache.get(name);
};
const lineClass = (name, attributes) => {
  const key = attributes ? `${name}|${JSON.stringify(attributes)}` : name;
  if (!lineCache.has(key)) lineCache.set(key, Decoration.line({ class: name, ...(attributes ? { attributes } : {}) }));
  return lineCache.get(key);
};

class CheckboxWidget extends WidgetType {
  constructor(checked, from) { super(); this.checked = checked; this.from = from; }
  eq(other) { return other.checked === this.checked && other.from === this.from; }
  toDOM(view) {
    const box = document.createElement('span');
    box.className = 'cm-lp-checkbox';
    box.dataset.done = this.checked ? 'true' : 'false';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(this.checked));
    box.innerHTML = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="3"/>'
      + (this.checked ? '<path d="M4.5 8.5l2.5 2.5 4.5-5"/>' : '') + '</svg>';
    box.addEventListener('mousedown', (event) => event.preventDefault());
    box.addEventListener('click', (event) => {
      event.preventDefault();
      view.dispatch({ changes: { from: this.from, to: this.from + 3, insert: this.checked ? '[ ]' : '[x]' } });
    });
    return box;
  }
  ignoreEvent() { return false; }
}

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

/** 表格单元格里的极简行内渲染：双链、粗体、斜体、行内代码、链接。 */
function miniInline(raw) {
  let text = escapeHtml(raw);
  text = text.replace(/`([^`]+)`/g, '<code class="cm-lp-code">$1</code>');
  text = text.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (all, name, alias) =>
    `<span class="cm-lp-wikilink">${(alias || name).trim()}</span>`);
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<span class="cm-lp-link">$1</span>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong class="cm-lp-strong">$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em class="cm-lp-em">$2</em>')
    .replace(/~~([^~]+)~~/g, '<del class="cm-lp-del">$1</del>');
  return text;
}

const splitTableRow = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());

/** 表格：整块换成真的 <table>，点一下回到源码。 */
class TableWidget extends WidgetType {
  constructor(rows, from) { super(); this.rows = rows; this.from = from; }
  eq(other) { return other.from === this.from && JSON.stringify(other.rows) === JSON.stringify(this.rows); }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-tablewrap';
    const table = document.createElement('table');
    table.className = 'cm-lp-table';
    this.rows.forEach((cells, index) => {
      const tr = document.createElement('tr');
      for (const cell of cells) {
        const el = document.createElement(index === 0 ? 'th' : 'td');
        el.innerHTML = miniInline(cell);
        tr.appendChild(el);
      }
      table.appendChild(tr);
    });
    wrap.appendChild(table);
    wrap.addEventListener('mousedown', (event) => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: this.from }, scrollIntoView: true });
    });
    return wrap;
  }
  ignoreEvent() { return false; }
}

/** frontmatter：整块换成属性面板，点一下回到源码。 */
class PropsWidget extends WidgetType {
  constructor(entries, from) { super(); this.entries = entries; this.from = from; }
  eq(other) { return other.from === this.from && JSON.stringify(other.entries) === JSON.stringify(this.entries); }
  toDOM(view) {
    const box = document.createElement('div');
    box.className = 'cm-lp-props';
    for (const [key, value] of this.entries) {
      const row = document.createElement('div');
      row.className = 'cm-lp-prop';
      const name = document.createElement('span');
      name.className = 'cm-lp-propkey';
      name.textContent = key;
      const val = document.createElement('span');
      val.className = 'cm-lp-propval';
      val.innerHTML = Array.isArray(value) ? value.map((item) => `<span class="cm-lp-proptag">${escapeHtml(item)}</span>`).join(' ') : miniInline(value);
      row.append(name, val);
      box.appendChild(row);
    }
    box.addEventListener('mousedown', (event) => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: this.from }, scrollIntoView: true });
    });
    return box;
  }
  ignoreEvent() { return false; }
}

// 日记页的图片路径是 `dayone-moment://<id>`：宿主会先把它解析成 data: URL（只读 Day One 的
// 本地媒体缓存），编辑器只管显示；解析不到就退成占位条，绝不把临时 URL 写回正文。
let momentResolver = null;
export function setMomentResolver(fn) { momentResolver = typeof fn === 'function' ? fn : null; }

/** 图片：外链直接显示，wiki 附件显示占位条。 */
class ImageWidget extends WidgetType {
  constructor(src, alt, moment = false) { super(); this.src = src; this.alt = alt; this.moment = moment; }
  eq(other) { return other.src === this.src && other.alt === this.alt && other.moment === this.moment; }
  toDOM() {
    if (this.moment && !this.src) {
      const chip = document.createElement('span');
      chip.className = 'cm-lp-embed';
      chip.textContent = `🖼 ${this.alt || '图片'}（未缓存）`;
      return chip;
    }
    if (!/^(https?:\/\/|data:image\/)/i.test(this.src)) {
      const chip = document.createElement('span');
      chip.className = 'cm-lp-embed';
      chip.textContent = `📄 ${this.alt || this.src}`;
      return chip;
    }
    const img = document.createElement('img');
    img.className = 'cm-lp-img';
    img.src = this.src;
    img.alt = this.alt || '';
    img.loading = 'lazy';
    return img;
  }
  ignoreEvent() { return true; }
}

class RuleWidget extends WidgetType {
  toDOM() { const el = document.createElement('span'); el.className = 'cm-lp-rule'; return el; }
  ignoreEvent() { return true; }
}

const CALLOUTS = {
  note: 'brand', abstract: 'brand', summary: 'brand', tldr: 'brand', info: 'brand', todo: 'brand',
  tip: 'brand', hint: 'brand', important: 'warn', success: 'success', check: 'success', done: 'success',
  question: 'warn', help: 'warn', faq: 'warn', warning: 'warn', caution: 'warn', attention: 'warn',
  failure: 'error', fail: 'error', missing: 'error', danger: 'error', error: 'error', bug: 'error',
  example: 'brand', quote: 'muted', cite: 'muted',
};

const WIKILINK = /\[\[([^\]\n|]+?)(?:\|([^\]\n]+))?\]\]/g;
const CALLOUT_LINE = /^(\s*>\s*)\[!([\w-]+)\]([+-]?)\s*(.*)$/;
const TASK_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\]\s+/;

/**
 * 生成整篇的 Live Preview 装饰。只吃 EditorState，可在无 DOM 环境单测。
 * live=false 时完全不隐藏标记（源码模式）。
 */
export function buildDecorations(state, live = true) {
  const rows = [];
  const doc = state.doc;
  const activeLines = new Set();
  for (const range of state.selection.ranges) {
    const start = doc.lineAt(range.from).number;
    const end = doc.lineAt(range.to).number;
    for (let n = start; n <= end; n += 1) activeLines.add(n);
  }
  const isActive = (first, last) => {
    for (let n = first; n <= last; n += 1) if (activeLines.has(n)) return true;
    return false;
  };
  let skipThrough = 0;
  let calloutKind = '';
  // frontmatter：整块渲染成属性面板（光标落在块里时恢复源码）
  if (doc.lines > 1 && /^---\s*$/.test(doc.line(1).text)) {
    let close = 0;
    for (let n = 2; n <= Math.min(doc.lines, 120); n += 1) {
      if (/^---\s*$/.test(doc.line(n).text)) { close = n; break; }
    }
    if (close) {
      skipThrough = close;
      if (!isActive(1, close)) {
        const entries = [];
        for (let n = 2; n < close; n += 1) {
          const pair = /^([^:#\s][^:]*):\s*(.*)$/.exec(doc.line(n).text);
          if (pair) entries.push([pair[1].trim(), pair[2].trim()]);
        }
        const from = doc.line(1).from;
        rows.push({ from, to: doc.line(close).to,
          deco: Decoration.replace({ widget: new PropsWidget(entries, from), block: true }) });
      }
    }
  }
  let fenceChar = '';
  for (let n = 1; n <= doc.lines; n += 1) {
    if (n <= skipThrough) continue;
    const line = doc.line(n);
    const text = line.text;
    const trimmed = text.trim();
    if (!trimmed) { calloutKind = ''; continue; }
    const active = !live || activeLines.has(n);
    const inFence = Boolean(fenceChar);
    const fence = /^\s*(`{3,}|~{3,})/.exec(text);
    if (fence) {
      if (!fenceChar) fenceChar = fence[1][0];
      else if (fenceChar === fence[1][0]) fenceChar = '';
      rows.push({ from: line.from, to: line.from, deco: lineClass('cm-lp-fence') });
      continue;
    }
    if (inFence) { rows.push({ from: line.from, to: line.from, deco: lineClass('cm-lp-codeblock') }); continue; }

    // 表格：表头 + 分隔行 + 若干行，整块渲染
    if (/^\s*\|.*\|\s*$/.test(text) && n < doc.lines) {
      const nextText = doc.line(n + 1).text;
      if (/^\s*\|?[\s:|-]+\|?\s*$/.test(nextText) && nextText.includes('-')) {
        let end = n + 1;
        while (end < doc.lines && /^\s*\|.*\|\s*$/.test(doc.line(end + 1).text)) end += 1;
        if (!isActive(n, end)) {
          const tableRows = [];
          for (let k = n; k <= end; k += 1) if (k !== n + 1) tableRows.push(splitTableRow(doc.line(k).text));
          const from = line.from;
          rows.push({ from, to: doc.line(end).to,
            deco: Decoration.replace({ widget: new TableWidget(tableRows, from), block: true }) });
        }
        n = end;
        calloutKind = '';
        continue;
      }
    }
    // 分割线
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(text)) {
      if (active) rows.push({ from: line.from, to: line.from, deco: lineClass('cm-lp-hrline') });
      else rows.push({ from: line.from, to: line.to, deco: Decoration.replace({ widget: new RuleWidget() }) });
      continue;
    }
    // 标题
    const heading = /^(#{1,6})\s+/.exec(text);
    if (heading) {
      rows.push({ from: line.from, to: line.from, deco: lineClass(`cm-lp-h${heading[1].length}`) });
      if (!active) rows.push({ from: line.from, to: line.from + heading[0].length, deco: hidden });
    }
    // 引用 / callout
    if (/^\s*>/.test(text)) {
      const callout = CALLOUT_LINE.exec(text);
      if (callout) {
        calloutKind = CALLOUTS[callout[2].toLowerCase()] || 'brand';
        rows.push({ from: line.from, to: line.from,
          deco: lineClass('cm-lp-callout cm-lp-calloutfirst', { 'data-kind': calloutKind }) });
        if (!active) {
          const head = line.from + callout[1].length + callout[2].length + 4;
          rows.push({ from: line.from, to: Math.min(head, line.to), deco: hidden });
        }
      } else if (calloutKind) {
        rows.push({ from: line.from, to: line.from,
          deco: lineClass('cm-lp-callout cm-lp-calloutbody', { 'data-kind': calloutKind }) });
        if (!active) {
          const quoteMark = /^\s*>\s?/.exec(text);
          if (quoteMark) rows.push({ from: line.from, to: line.from + quoteMark[0].length, deco: hidden });
        }
      } else {
        rows.push({ from: line.from, to: line.from, deco: lineClass('cm-lp-quote') });
        if (!active) {
          const quoteMark = /^\s*>\s?/.exec(text);
          if (quoteMark) rows.push({ from: line.from, to: line.from + quoteMark[0].length, deco: hidden });
        }
      }
    }
    // 待办
    const task = TASK_RE.exec(text);
    if (task) {
      rows.push({ from: line.from, to: line.from, deco: lineClass('cm-lp-task') });
      const boxFrom = line.from + task[1].length + task[2].length + 1;
      if (active) {
        rows.push({ from: line.from, to: line.from + task[0].length, deco: markClass('cm-lp-taskraw') });
      } else {
        rows.push({ from: line.from, to: boxFrom, deco: hidden });
        rows.push({ from: boxFrom, to: boxFrom + 3,
          deco: Decoration.replace({ widget: new CheckboxWidget(task[3] !== ' ', boxFrom) }) });
        rows.push({ from: boxFrom + 3, to: boxFrom + 4, deco: hidden });
      }
    }
    // 行内样式
    syntaxTree(state).iterate({
      from: line.from,
      to: line.to,
      enter: (node) => {
        const cls = MARK_CLASS[node.name];
        if (!cls) return true;
        const marks = [];
        for (let child = node.node.firstChild; child; child = child.nextSibling) {
          if (/Mark$/.test(child.name)) marks.push(child);
        }
        if (!marks.length) return true;
        const contentFrom = marks[0].to;
        const contentTo = marks[marks.length - 1].from;
        if (contentTo > contentFrom) rows.push({ from: contentFrom, to: contentTo, deco: markClass(cls) });
        if (!active) for (const marker of marks) rows.push({ from: marker.from, to: marker.to, deco: hidden });
        return false;
      },
    });
    // 图片与附件嵌入
    if (!inFence && text.includes('![')) {
      const imageRe = /!\[([^\]\n]*)\]\(([^)\s]+)\)/g;
      let match;
      while ((match = imageRe.exec(text))) {
        if (active) continue;
        const momentMatch = /^dayone-moment:\/\/(.+)$/.exec(match[2]);
        const src = momentMatch ? (momentResolver?.(momentMatch[1]) || '') : match[2];
        rows.push({ from: line.from + match.index, to: line.from + match.index + match[0].length,
          deco: Decoration.replace({ widget: new ImageWidget(src, match[1], Boolean(momentMatch)) }) });
      }
    }
    if (!inFence && text.includes('![[')) {
      const embedRe = /!\[\[([^\]\n]+)\]\]/g;
      let match;
      while ((match = embedRe.exec(text))) {
        if (active) continue;
        rows.push({ from: line.from + match.index, to: line.from + match.index + match[0].length,
          deco: Decoration.replace({ widget: new ImageWidget('', match[1]) }) });
      }
    }
    // 双链（lezer 不解析，自己扫；跳过 ![[...]] 的嵌入）
    if (!inFence && text.includes('[[')) {
      WIKILINK.lastIndex = 0;
      let match;
      while ((match = WIKILINK.exec(text))) {
        if (match.index > 0 && text[match.index - 1] === '!') continue;
        const start = line.from + match.index;
        const label = match[2] ? match[2] : match[1];
        const labelOffset = match[2] ? match[0].indexOf(match[2]) : 2;
        const labelFrom = start + labelOffset;
        rows.push({ from: labelFrom, to: labelFrom + label.length, deco: markClass('cm-lp-wikilink') });
        if (!active) {
          if (labelFrom > start) rows.push({ from: start, to: labelFrom, deco: hidden });
          const tailFrom = labelFrom + label.length;
          if (start + match[0].length > tailFrom) rows.push({ from: tailFrom, to: start + match[0].length, deco: hidden });
        }
      }
    }
  }
  return Decoration.set(rows.map((row) => row.deco.range(row.from, row.to)), true);
}

const liveEffect = StateEffect.define();
const liveField = StateField.define({
  create: () => true,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(liveEffect)) return effect.value;
    return value;
  },
});

// 块级装饰（表格、frontmatter）只能由 StateField 提供，ViewPlugin 会被 CM6 拒绝。
const decorationsField = StateField.define({
  create: (state) => buildDecorations(state, state.field(liveField)),
  update: (value, tr) => {
    const liveChanged = tr.startState.field(liveField) !== tr.state.field(liveField);
    if (!tr.docChanged && !tr.selection && !liveChanged) return value;
    return buildDecorations(tr.state, tr.state.field(liveField));
  },
  provide: (field) => EditorView.decorations.from(field),
});

/* --------------------------------------------------------------- 命令 */

const wrapSelection = (before, after = before) => (view) => {
  const { state } = view;
  const changes = [];
  const ranges = [];
  for (const range of state.selection.ranges) {
    const outerBefore = state.sliceDoc(Math.max(0, range.from - before.length), range.from) === before;
    const outerAfter = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + after.length)) === after;
    if (outerBefore && outerAfter) {
      changes.push({ from: range.from - before.length, to: range.from }, { from: range.to, to: range.to + after.length });
      ranges.push(EditorSelection.range(range.from - before.length, range.to - before.length));
    } else {
      changes.push({ from: range.from, insert: before }, { from: range.to, insert: after });
      ranges.push(EditorSelection.range(range.from + before.length, range.to + before.length));
    }
  }
  view.dispatch({ changes, selection: EditorSelection.create(ranges) });
  return true;
};

const lineTransform = (transform) => (view) => {
  const { state } = view;
  const numbers = new Set();
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let n = first; n <= last; n += 1) numbers.add(n);
  }
  const ordered = [...numbers].sort((a, b) => a - b);
  const texts = ordered.map((n) => state.doc.line(n).text);
  const next = transform(texts);
  const changes = [];
  ordered.forEach((n, index) => {
    if (next[index] !== texts[index]) {
      const line = state.doc.line(n);
      changes.push({ from: line.from, to: line.to, insert: next[index] });
    }
  });
  if (!changes.length) return false;
  view.dispatch({ changes });
  return true;
};

const setHeading = (level) => lineTransform((lines) => lines.map((line) => {
  const stripped = line.replace(/^#{1,6}\s+/, '');
  return level === 0 ? stripped : `${'#'.repeat(level)} ${stripped}`;
}));

const togglePrefix = (prefix, pattern) => lineTransform((lines) => {
  const all = lines.every((line) => !line.trim() || pattern.test(line));
  return lines.map((line) => {
    const stripped = line.replace(pattern, '');
    if (all) return stripped;
    if (!line.trim()) return prefix;
    return stripped.replace(/^(\s*)/, `$1${prefix}`);
  });
});

const toggleOrdered = () => lineTransform((lines) => {
  const all = lines.every((line) => !line.trim() || /^\s*\d+[.)]\s+/.test(line));
  let index = 0;
  return lines.map((line) => {
    const stripped = line.replace(/^\s*\d+[.)]\s+/, '');
    if (all) return stripped;
    index += 1;
    if (!line.trim()) return `${index}. `;
    return stripped.replace(/^(\s*)/, `$1${index}. `);
  });
});

const toggleTask = () => lineTransform((lines) => lines.map((line) => {
  const hit = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\]\s+/.exec(line);
  if (hit) return `${hit[1]}${hit[2]} [${hit[3] === ' ' ? 'x' : ' '}] ${line.slice(hit[0].length)}`;
  const marker = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line);
  if (marker) return `${marker[1]}${marker[2]} [ ] ${line.slice(marker[0].length)}`;
  if (!line.trim()) return '- [ ] ';
  return line.replace(/^(\s*)/, '$1- [ ] ');
}));

const LIST_PREFIX = /^(\s*)([-*+]|\d+[.)])(\s+\[[ xX]\]|[ \t]+)/;

// Enter：有内容的列表项交给 lang-markdown 续写；只剩标记的空项则删掉标记、结束列表。
const continueList = (view) => {
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty) return insertNewlineContinueMarkup(view);
  const line = state.doc.lineAt(range.head);
  const prefix = LIST_PREFIX.exec(line.text);
  if (!prefix) return false;
  const rest = line.text.slice(prefix[0].length);
  if (rest.trim() !== '') return insertNewlineContinueMarkup(view);
  view.dispatch({ changes: { from: line.from, to: line.from + prefix[0].length, insert: '' } });
  return true;
};

const swapLine = (dir) => (view) => {
  const { state } = view;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const other = dir < 0
    ? (line.number > 1 ? state.doc.line(line.number - 1) : null)
    : (line.number < state.doc.lines ? state.doc.line(line.number + 1) : null);
  if (!other) return false;
  const head = dir < 0 ? other : line;
  const tail = dir < 0 ? line : other;
  const changes = { from: head.from, to: tail.to, insert: `${tail.text}\n${head.text}` };
  const shift = dir < 0 ? -(other.length + 1) : other.length + 1;
  view.dispatch({ changes, selection: { anchor: Math.max(head.from, pos + shift) }, scrollIntoView: true });
  return true;
};

const duplicateLine = (view) => {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const insert = `\n${line.text}`;
  view.dispatch({
    changes: { from: line.to, insert },
    selection: { anchor: state.selection.main.head + insert.length },
    scrollIntoView: true,
  });
  return true;
};

const deleteLine = (view) => {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const from = line.number > 1 ? line.from - 1 : line.from;
  const to = line.number > 1 ? line.to : Math.min(line.to + 1, state.doc.length);
  view.dispatch({ changes: { from, to }, selection: { anchor: Math.max(0, from) } });
  return true;
};

const insertTable = (view) => {
  const snippet = '| 列一 | 列二 |\n| --- | --- |\n|  |  |';
  const range = view.state.selection.main;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: snippet },
    selection: { anchor: range.from + snippet.length },
    scrollIntoView: true,
  });
  return true;
};

const insertWrapped = (open, close, hint) => (view) => {
  const { state } = view;
  const range = state.selection.main;
  const selected = state.sliceDoc(range.from, range.to) || hint;
  const insert = `${open}${selected}${close}`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.range(range.from + open.length, range.from + open.length + selected.length),
  });
  return true;
};

/* --------------------------------------------------------------- 命令面板 */

function paletteCommands(onFollowLink) {
  return [
    { id: 'heading1', label: '标题 1', run: setHeading(1) },
    { id: 'heading2', label: '标题 2', run: setHeading(2) },
    { id: 'heading3', label: '标题 3', run: setHeading(3) },
    { id: 'heading0', label: '正文（取消标题）', run: setHeading(0) },
    { id: 'bold', label: '加粗', run: wrapSelection('**') },
    { id: 'italic', label: '斜体', run: wrapSelection('*') },
    { id: 'code', label: '行内代码', run: wrapSelection('`') },
    { id: 'link', label: '插入链接', run: insertWrapped('[', '](url)', '链接文字') },
    { id: 'wikilink', label: '插入双链', run: insertWrapped('[[', ']]', '笔记标题') },
    { id: 'bullet', label: '无序列表', run: togglePrefix('- ', /^\s*[-*+]\s+/) },
    { id: 'ordered', label: '有序列表', run: toggleOrdered() },
    { id: 'task', label: '待办（勾选/取消）', run: toggleTask() },
    { id: 'quote', label: '引用 / callout', run: togglePrefix('> ', /^\s*>\s+/) },
    { id: 'table', label: '插入表格', run: insertTable },
    { id: 'move-up', label: '上移这一行', run: swapLine(-1) },
    { id: 'move-down', label: '下移这一行', run: swapLine(1) },
    { id: 'duplicate', label: '复制这一行', run: duplicateLine },
    { id: 'delete-line', label: '删除这一行', run: deleteLine },
    { id: 'follow', label: '打开光标处的双链', run: (view) => {
      const { state } = view;
      const line = state.doc.lineAt(state.selection.main.head);
      const re = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
      let target = null;
      let match;
      while ((match = re.exec(line.text))) {
        const start = line.from + match.index;
        if (!target) target = match[1].trim();
        if (state.selection.main.head >= start && state.selection.main.head <= start + match[0].length) {
          target = match[1].trim();
          break;
        }
      }
      if (!target) return false;
      onFollowLink?.(target);
      return true;
    } },
  ];
}

function openPalette(view, commands) {
  if (view.dom.querySelector('.cm-lp-palette')) return;
  const box = document.createElement('div');
  box.className = 'cm-lp-palette';
  const input = document.createElement('input');
  input.className = 'cm-lp-paletteinput';
  input.placeholder = '输入命令…（↑↓ 选择，Enter 执行，Esc 关闭）';
  const list = document.createElement('div');
  list.className = 'cm-lp-palettelist';
  box.append(input, list);
  view.dom.appendChild(box);
  let filtered = commands;
  let index = 0;
  const close = () => { box.remove(); view.focus(); };
  const render = () => {
    list.textContent = '';
    filtered.forEach((command, at) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `cm-lp-paletteitem${at === index ? ' is-active' : ''}`;
      item.textContent = command.label;
      item.addEventListener('mousedown', (event) => { event.preventDefault(); close(); command.run(view); });
      list.appendChild(item);
    });
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'cm-lp-paletteempty';
      empty.textContent = '没有匹配的命令';
      list.appendChild(empty);
    }
  };
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase();
    filtered = commands.filter((command) => !query || command.label.toLowerCase().includes(query) || command.id.includes(query));
    index = 0;
    render();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key === 'ArrowDown') { event.preventDefault(); index = Math.min(index + 1, Math.max(0, filtered.length - 1)); render(); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); index = Math.max(index - 1, 0); render(); return; }
    if (event.key === 'Enter') {
      event.preventDefault();
      const command = filtered[index];
      if (command) { close(); command.run(view); }
    }
  });
  render();
  input.focus();
}

/* --------------------------------------------------------------- / 斜杠指令 */

const todayIsoDate = (offset = 0) => {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  const pad = (value) => String(value).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
};

const insertBlock = (text) => (view) => {
  const range = view.state.selection.main;
  const line = view.state.doc.lineAt(range.from);
  const atLineStart = range.from === line.from;
  const insert = atLineStart ? text : `\n${text}`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: { anchor: range.from + insert.length },
    scrollIntoView: true,
  });
  return true;
};

/** / 指令清单：label 是打出来的词（不含 /），run 拿到 view 执行。 */
function slashCommands(onFollowLink) {
  const palette = paletteCommands(onFollowLink);
  const run = (id) => palette.find((command) => command.id === id)?.run;
  return [
    { label: '待办', detail: '新增一行 - [ ]', alias: ['todo', 'task'], run: run('task') },
    { label: '标题1', detail: '一级标题', alias: ['h1'], run: setHeading(1) },
    { label: '标题2', detail: '二级标题', alias: ['h2'], run: setHeading(2) },
    { label: '标题3', detail: '三级标题', alias: ['h3'], run: setHeading(3) },
    { label: '列表', detail: '无序列表', alias: ['list', 'bullet'], run: togglePrefix('- ', /^\s*[-*+]\s+/) },
    { label: '编号', detail: '有序列表', run: toggleOrdered() },
    { label: '引用', detail: '引用块', alias: ['quote'], run: togglePrefix('> ', /^\s*>\s+/) },
    { label: 'callout', detail: '> [!note] 提示块', run: insertBlock('> [!note] 标题\n> 内容') },
    { label: '警示', detail: '> [!warning]', run: insertBlock('> [!warning] 注意\n> 内容') },
    { label: '代码', detail: '代码块', alias: ['code'], run: insertBlock('```\n\n```') },
    { label: '表格', detail: '插入 2×2 表格', alias: ['table'], run: insertTable },
    { label: '分割线', detail: '---', alias: ['hr', 'divider'], run: insertBlock('---') },
    { label: '双链', detail: '[[笔记]]', alias: ['link', 'wiki'], run: insertWrapped('[[', ']]', '笔记标题') },
    { label: '链接', detail: '[文字](url)', run: insertWrapped('[', '](url)', '链接文字') },
    { label: '加粗', detail: '**文字**', run: wrapSelection('**') },
    { label: '斜体', detail: '*文字*', run: wrapSelection('*') },
    { label: '行内代码', detail: '`代码`', run: wrapSelection('`') },
    { label: '今天', detail: '[[今天的日期]]', alias: ['today'], run: insertAtCursor(`[[${todayIsoDate()}]] `) },
    { label: '明天', detail: '[[明天的日期]]', run: insertAtCursor(`[[${todayIsoDate(1)}]] `) },
  ];
}

const insertAtCursor = (text) => (view) => {
  const range = view.state.selection.main;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: text },
    selection: { anchor: range.from + text.length },
    scrollIntoView: true,
  });
  return true;
};

/** 过滤：查询串为空返回全部；否则按标签/别名包含匹配。 */
function filterSlashCommands(commands, query) {
  const needle = String(query || '').toLowerCase();
  if (!needle) return commands;
  const scored = [];
  for (const command of commands) {
    const label = command.label.toLowerCase();
    let score = -1;
    if (label === needle) score = 0;
    else if (label.startsWith(needle)) score = 1;
    else if (label.includes(needle)) score = 2;
    else if ((command.alias || []).some((alias) => String(alias).toLowerCase().includes(needle))) score = 3;
    if (score >= 0) scored.push({ command, score });
  }
  // 前缀命中排在包含命中前面：/表 → 表格 先于 列表
  return scored.sort((a, b) => a.score - b.score || a.command.label.length - b.command.label.length)
    .map((row) => row.command);
}

const SLASH_TRIGGER = /(?:^|[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\/([\p{L}\p{N}_-]*)$/u;

/**
 * / 指令菜单：自己接管键盘（捕获阶段拦 keydown），
 * 所以 ↑↓ 选择、Enter 执行、Esc 关闭、选中项高亮都由这里保证。
 */
class SlashMenu {
  constructor(view, onFollowLink) {
    this.view = view;
    this.commands = slashCommands(onFollowLink);
    this.items = [];
    this.index = 0;
    this.query = '';
    this.from = -1;
    this.open = false;
    this.box = null;
    this.onKeyDown = (event) => this.handleKey(event);
    view.dom.addEventListener('keydown', this.onKeyDown, true);
  }

  destroy() {
    this.view.dom.removeEventListener('keydown', this.onKeyDown, true);
    this.hide();
  }

  ensureBox() {
    if (this.box) return this.box;
    const box = document.createElement('div');
    box.className = 'cm-lp-palette cm-lp-palette--slash';
    box.setAttribute('role', 'listbox');
    const hint = document.createElement('div');
    hint.className = 'cm-lp-palettehint';
    const list = document.createElement('div');
    list.className = 'cm-lp-palettelist';
    box.append(hint, list);
    this.view.dom.appendChild(box);
    this.box = box;
    this.hint = hint;
    this.list = list;
    return box;
  }

  hide() {
    this.open = false;
    this.items = [];
    if (this.box) { this.box.remove(); this.box = null; this.list = null; this.hint = null; }
  }

  /** 光标前的 /xxx 决定菜单内容与位置 */
  sync() {
    const view = this.view;
    const selection = view.state.selection.main;
    if (!selection.empty) return this.hide();
    const pos = selection.head;
    const line = view.state.doc.lineAt(pos);
    const before = view.state.doc.sliceString(line.from, pos);
    const match = SLASH_TRIGGER.exec(before);
    if (!match) return this.hide();
    const query = match[1];
    const items = filterSlashCommands(this.commands, query);
    const from = pos - query.length - 1;
    if (query !== this.query) { this.query = query; this.index = 0; }
    this.from = from;
    this.items = items;
    this.open = true;
    if (this.index >= items.length) this.index = Math.max(0, items.length - 1);
    this.render(pos);
  }

  render(pos) {
    const box = this.ensureBox();
    this.hint.textContent = `/${this.query}    ↑↓ 选择 · Enter 插入 · Esc 关闭`;
    this.list.textContent = '';
    if (!this.items.length) {
      const empty = document.createElement('div');
      empty.className = 'cm-lp-paletteempty';
      empty.textContent = '没有匹配的指令';
      this.list.appendChild(empty);
    }
    this.items.forEach((command, at) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `cm-lp-paletteitem${at === this.index ? ' is-active' : ''}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', at === this.index ? 'true' : 'false');
      item.dataset.index = String(at);
      const label = document.createElement('span');
      label.textContent = `/${command.label}`;
      const detail = document.createElement('span');
      detail.className = 'cm-completionDetail';
      detail.textContent = command.detail || '';
      item.append(label, detail);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        this.index = at;
        this.apply();
      });
      this.list.appendChild(item);
    });
    // 在 update 里读布局会被 CM6 拒绝（"layout isn't allowed during an update"），延后测量
    box.style.left = '10px';
    box.style.top = '10px';
    const token = box;
    setTimeout(() => { if (this.box === token) this.position(pos); }, 0);
  }

  position(pos) {
    const box = this.box;
    if (!box) return;
    let coords = null;
    let base = { left: 0, top: 0, width: 320 };
    try {
      coords = this.view.coordsAtPos(pos);
      base = this.view.dom.getBoundingClientRect();
    } catch { /* 无布局环境（测试）里就放在左上角 */ }
    const size = box.getBoundingClientRect();
    const width = size.width || 300;
    const height = size.height || 280;
    const left = coords ? Math.max(8, Math.min(coords.left - base.left, Math.max(8, base.width - width - 8))) : 10;
    const wanted = coords ? coords.bottom - base.top + 6 : 10;
    const top = Math.max(8, Math.min(wanted, Math.max(8, base.height - Math.min(height, base.height - 16) - 8)));
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  }

  handleKey(event) {
    if (!this.open) return;
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (this.items.length) {
        const step = key === 'ArrowDown' ? 1 : -1;
        this.index = (this.index + step + this.items.length) % this.items.length;
        this.render(this.view.state.selection.main.head);
      }
      return;
    }
    if (key === 'Enter' || key === 'Tab') {
      if (!this.items.length) return;
      event.preventDefault();
      event.stopPropagation();
      this.apply();
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.hide();
    }
  }

  apply() {
    const command = this.items[this.index];
    if (!command) return this.hide();
    const view = this.view;
    const pos = view.state.selection.main.head;
    const from = this.from;
    this.hide();
    view.dispatch({ changes: { from, to: pos, insert: '' }, selection: { anchor: from } });
    command.run(view);
    view.focus();
  }
}

const slashMenuExtension = (onFollowLink) => ViewPlugin.fromClass(class {
  constructor(view) { this.menu = new SlashMenu(view, onFollowLink); }
  update(update) {
    if (update.docChanged || update.selectionSet) this.menu.sync();
  }
  destroy() { this.menu.destroy(); }
});

/* --------------------------------------------------------------- 主题 */

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '14px', color: 'var(--dsw-alias-label-primary)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.8', overflow: 'auto' },
  '.cm-content': { padding: '14px 18px 64px', caretColor: 'var(--dsw-alias-brand-primary)' },
  '.cm-line': { padding: '1px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--dsw-alias-brand-primary)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, transparent)' },
  '.cm-placeholder': { color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-h1': { fontSize: '1.6em', fontWeight: '700', lineHeight: '1.45', paddingTop: '0.35em' },
  '.cm-lp-h2': { fontSize: '1.32em', fontWeight: '700', lineHeight: '1.45', paddingTop: '0.3em' },
  '.cm-lp-h3': { fontSize: '1.16em', fontWeight: '600', paddingTop: '0.25em' },
  '.cm-lp-h4, .cm-lp-h5, .cm-lp-h6': { fontSize: '1.02em', fontWeight: '600', color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-strong': { fontWeight: '700' },
  '.cm-lp-em': { fontStyle: 'italic' },
  '.cm-lp-code': { fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', fontSize: '0.94em',
    background: 'var(--dsw-alias-bg-layer-2)', borderRadius: '4px', padding: '0 3px' },
  '.cm-lp-del': { textDecoration: 'line-through', color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-link, .cm-lp-wikilink': { color: 'var(--dsw-alias-brand-primary)', textDecoration: 'underline', textUnderlineOffset: '3px' },
  '.cm-lp-quote': { borderLeft: '3px solid var(--dsw-alias-border-l1)', paddingLeft: '12px', color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-callout': { borderLeft: '3px solid var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-bg-layer-2)',
    paddingLeft: '12px', borderRadius: '4px' },
  '.cm-lp-callout[data-kind="success"]': { borderLeftColor: 'var(--dsw-alias-state-success-primary)' },
  '.cm-lp-callout[data-kind="warn"]': { borderLeftColor: 'var(--dsw-alias-state-warn-primary)' },
  '.cm-lp-callout[data-kind="error"]': { borderLeftColor: 'var(--dsw-alias-state-error-primary)' },
  '.cm-lp-callout[data-kind="muted"]': { borderLeftColor: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-checkbox': { display: 'inline-flex', verticalAlign: '-3px', marginRight: '6px',
    color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
  '.cm-lp-checkbox[data-done="true"]': { color: 'var(--dsw-alias-brand-primary)' },
  '.cm-lp-rule': { display: 'inline-block', width: '100%', borderTop: '1px solid var(--dsw-alias-border-l1)', verticalAlign: 'middle' },
  '.cm-lp-calloutfirst': { fontWeight: '600', borderTopLeftRadius: '6px', borderTopRightRadius: '6px' },
  '.cm-lp-calloutfirst::before': { content: '"📝 "', marginRight: '2px' },
  '.cm-lp-calloutfirst[data-kind="warn"]::before': { content: '"⚠️ "' },
  '.cm-lp-calloutfirst[data-kind="error"]::before': { content: '"⚡ "' },
  '.cm-lp-calloutfirst[data-kind="success"]::before': { content: '"✅ "' },
  '.cm-lp-calloutfirst[data-kind="muted"]::before': { content: '"💬 "' },
  '.cm-lp-calloutbody': { borderTopLeftRadius: '0', borderTopRightRadius: '0', marginTop: '-1px' },
  '.cm-lp-tablewrap': { padding: '6px 0', overflowX: 'auto' },
  '.cm-lp-table': { borderCollapse: 'collapse', fontSize: '0.94em', minWidth: '60%' },
  '.cm-lp-table th, .cm-lp-table td': { border: '1px solid var(--dsw-alias-border-l1)', padding: '5px 9px', textAlign: 'left' },
  '.cm-lp-table th': { background: 'var(--dsw-alias-bg-layer-2)', fontWeight: '600' },
  '.cm-lp-props': { display: 'grid', gridTemplateColumns: 'auto minmax(0,1fr)', gap: '4px 14px',
    border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-2)',
    padding: '8px 12px', fontSize: '0.92em' },
  '.cm-lp-propkey': { color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-proptag': { color: 'var(--dsw-alias-brand-primary)', background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)',
    borderRadius: '5px', padding: '0 5px', marginRight: '4px' },
  '.cm-tooltip-autocomplete': { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px',
    background: 'var(--dsw-alias-bg-base)', boxShadow: '0 10px 26px rgb(0 0 0 / 16%)', overflow: 'hidden' },
  '.cm-tooltip-autocomplete > ul': { fontFamily: 'inherit', fontSize: '13px', maxHeight: '240px' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '5px 10px', lineHeight: '1.5' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-brand-primary)' },
  '.cm-completionDetail': { color: 'var(--dsw-alias-label-secondary)', fontStyle: 'normal', marginLeft: '8px', fontSize: '11.5px' },
  '.cm-lp-palette': { position: 'absolute', zIndex: '20', top: '8px', left: '50%', transform: 'translateX(-50%)',
    width: 'min(420px, 90%)', background: 'var(--dsw-alias-bg-base)', border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: '10px', boxShadow: '0 12px 32px rgb(0 0 0 / 18%)', overflow: 'hidden' },
  // 必须排在 .cm-lp-palette 之后：同优先级，后者覆盖前者（transform/left/top/width）
  '.cm-lp-palette.cm-lp-palette--slash': { left: '0', top: '0', transform: 'none', width: '300px', maxWidth: 'calc(100% - 20px)' },
  '.cm-lp-palette--slash .cm-lp-palettelist': { maxHeight: '260px' },
  '.cm-lp-palettehint': { padding: '6px 10px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)',
    borderBottom: '1px solid var(--dsw-alias-border-l1)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  '.cm-lp-paletteinput': { width: '100%', boxSizing: 'border-box', border: '0', borderBottom: '1px solid var(--dsw-alias-border-l1)',
    background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px', padding: '10px 12px', outline: 'none' },
  '.cm-lp-palettelist': { maxHeight: '280px', overflowY: 'auto', padding: '4px' },
  '.cm-lp-paletteitem': { display: 'block', width: '100%', textAlign: 'left', border: '0', borderRadius: '6px',
    background: 'none', color: 'inherit', font: 'inherit', fontSize: '13px', padding: '6px 9px', cursor: 'pointer' },
  '.cm-lp-paletteitem.is-active': { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-brand-primary)' },
  '.cm-lp-paletteempty': { padding: '8px 10px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-img': { maxWidth: '100%', height: 'auto', borderRadius: '6px', verticalAlign: 'middle' },
  '.cm-lp-embed': { border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '6px', padding: '0 6px',
    color: 'var(--dsw-alias-label-secondary)', fontSize: '0.94em' },
  '.cm-lp-fence': { color: 'var(--dsw-alias-label-secondary)' },
  '.cm-lp-codeblock': { background: 'var(--dsw-alias-bg-layer-2)', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', fontSize: '0.94em' },
});

const highlight = HighlightStyle.define([
  { tag: tags.processingInstruction, color: 'var(--dsw-alias-label-secondary)' },
  { tag: tags.contentSeparator, color: 'var(--dsw-alias-label-secondary)' },
  { tag: tags.heading1, fontWeight: '700', fontSize: '1.6em' },
  { tag: tags.heading2, fontWeight: '700', fontSize: '1.32em' },
  { tag: tags.heading3, fontWeight: '600', fontSize: '1.16em' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--dsw-alias-brand-primary)' },
  { tag: tags.url, color: 'var(--dsw-alias-label-secondary)' },
  { tag: tags.monospace, fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace' },
  { tag: tags.quote, color: 'var(--dsw-alias-label-secondary)' },
]);

/* --------------------------------------------------------------- 入口 */

export function createEditor(options) {
  const { parent, doc = '', live = true, onDocChanged, onSave, onToggleRead, onFollowLink, resolveMoment } = options;
  // 每建一个编辑器就换一次解析器：笔记页不传 → 清空，避免跨页串用旧的 data: URL。
  setMomentResolver(resolveMoment || null);

  const commandKeymap = [
    { key: 'Mod-b', run: wrapSelection('**') },
    { key: 'Mod-i', run: wrapSelection('*') },
    { key: 'Mod-k', run: insertWrapped('[', '](url)', '链接文字') },
    { key: 'Mod-Shift-k', run: insertWrapped('[[', ']]', '笔记标题') },
    { key: 'Mod-`', run: wrapSelection('`') },
    { key: 'Mod-Enter', run: toggleTask() },
    { key: 'Mod-1', run: setHeading(1) },
    { key: 'Mod-2', run: setHeading(2) },
    { key: 'Mod-3', run: setHeading(3) },
    { key: 'Mod-4', run: setHeading(4) },
    { key: 'Mod-5', run: setHeading(5) },
    { key: 'Mod-6', run: setHeading(6) },
    { key: 'Mod-0', run: setHeading(0) },
    { key: 'Mod-Shift-8', run: togglePrefix('- ', /^\s*[-*+]\s+/) },
    { key: 'Mod-Shift-7', run: toggleOrdered() },
    { key: 'Mod-Shift-9', run: toggleTask() },
    { key: 'Mod-Shift-.', run: togglePrefix('> ', /^\s*>\s+/) },
    { key: 'Enter', run: continueList },
    { key: 'Backspace', run: deleteMarkupBackward },
    { key: 'Mod-e', run: () => { onToggleRead?.(); return true; } },
    { key: 'Mod-s', run: () => { onSave?.(); return true; } },
    { key: 'Mod-p', run: (view) => { openPalette(view, paletteCommands(onFollowLink)); return true; } },
    { key: 'Mod-Shift-p', run: (view) => { openPalette(view, paletteCommands(onFollowLink)); return true; } },
    { key: 'Mod-Alt-ArrowUp', run: swapLine(-1) },
    { key: 'Mod-Alt-ArrowDown', run: swapLine(1) },
    { key: 'Mod-d', run: duplicateLine },
    { key: 'Mod-Shift-Backspace', run: deleteLine },
  ];

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        history(),
        drawSelection(),
        rectangularSelection(),
        EditorView.lineWrapping,
        highlightSelectionMatches(),
        // lang-markdown 自带 Enter/Backspace 的 keymap，优先级更高；用 Prec.highest 抢回来
        Prec.highest(keymap.of(commandKeymap)),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab, ...searchKeymap]),
        markdown({ base: markdownLanguage }),
        slashMenuExtension(onFollowLink),
        liveField.init(() => live),
        decorationsField,
        syntaxHighlighting(highlight),
        EditorState.tabSize.of(4),
        indentUnit.of('    '),
        cmPlaceholder('直接写 Markdown；输入 / 唤起指令：待办、标题、表格、callout…'),
        theme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onDocChanged?.(update.state.doc.toString());
        }),
      ],
    }),
  });

  return {
    view,
    getDoc: () => view.state.doc.toString(),
    setLive(next) { view.dispatch({ effects: liveEffect.of(next) }); },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}

// 供测试/宿主自检：和编辑器同一份实例，避免多副本导致的 syntaxTree 失配
export const __debugCommands = { continueList, wrapSelection, setHeading, toggleTask };
export { EditorState, EditorView, EditorSelection, markdown, markdownLanguage, syntaxTree, openPalette, paletteCommands,
  slashCommands };
