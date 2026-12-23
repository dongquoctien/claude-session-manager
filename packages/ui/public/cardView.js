/**
 * "Show on cards" (Task settings › Cards): which parts of a task card and of
 * a conversation row show in the list.
 *
 * Kept per kind of window in localStorage: the desktop widget's narrow card
 * and the browser each have their own choice (the widget starts Compact, the
 * browser Full). Applied as classes on the list — `cv-h-<id>` hides a part,
 * `cv-n-<id>` shows it only while it needs the user (`.cv-needs` on the part,
 * set where it is built) — so CSS does the hiding and a change needs no
 * re-render. Afterwards `tidy` hides the boxes that were left with nothing
 * visible in them (the PR line, the task's info block…).
 *
 * The tab shows a sample card (made-up data, the list's own classes) that
 * follows the choice, and next to each part a picture of it: the same piece
 * of that sample. Changes wait for the dialog's Save, like every other tab.
 */

/**
 * @typedef {'show'|'needs'|'hide'} CardChoice
 * @typedef {{ id: string, label: string, group: 'task'|'row', three?: boolean, desc: string, needs?: string }} CardItem
 */

/** @type {CardItem[]} */
export const CARD_ITEMS = [
  { id: 'rel', label: 'Related tickets', group: 'task', desc: 'Jira links of the task: related, blocks…' },
  { id: 'sum', label: 'Jira summary', group: 'task', desc: 'The task\'s title from Jira' },
  { id: 'prs', label: 'Pull requests', group: 'task', three: true, desc: 'The PR chips', needs: 'there are comments to answer, changes asked for or an approval dismissed' },
  { id: 'stg', label: 'STG chip', group: 'task', three: true, desc: 'The task\'s rows in the staging sheet', needs: 'the sheet has a step for you (QA failed, set it to Selected…)' },
  { id: 'via', label: 'via <branch>', group: 'task', desc: 'Whose PRs they are, when the task has none of its own' },
  { id: 'dep', label: 'Deploys', group: 'task', three: true, desc: 'Where it is deployed: DEV / STG / PROD', needs: 'a reset removed it, or its deploys fail' },
  { id: 'next', label: 'Next step', group: 'task', three: true, desc: 'What to do next, with its button', needs: 'it is a step for you to do, not "QA is testing…"' },
  { id: 'folder', label: 'Folder', group: 'row', desc: 'Where each conversation ran (the task head names its repos)' },
  { id: 'branch', label: 'Branch', group: 'row', desc: 'The branch it worked on' },
  { id: 'when', label: 'Time', group: 'row', desc: 'When it was last active' },
  { id: 'id', label: 'Session id', group: 'row', desc: 'The first 8 characters of its id' },
  { id: 'src', label: 'Title source', group: 'row', desc: 'Where its title comes from' },
  { id: 'prompt', label: 'Last prompt', group: 'row', desc: 'The last thing typed in it' },
  { id: 'linked', label: 'How it was filed', group: 'row', desc: '"linked by you", "via /rename"… (a guess always says so)' },
];

const IDS = new Set(CARD_ITEMS.map((i) => i.id));
const THREE = new Set(CARD_ITEMS.filter((i) => i.three).map((i) => i.id));

/** Only what differs from "show". */
export const CARD_PRESETS = {
  full: {},
  compact: { rel: 'hide', via: 'hide', dep: 'needs', next: 'needs', folder: 'hide', id: 'hide', src: 'hide', prompt: 'hide', linked: 'hide' },
  minimal: { rel: 'hide', sum: 'hide', prs: 'needs', stg: 'needs', via: 'hide', dep: 'needs', next: 'needs', folder: 'hide', branch: 'hide', id: 'hide', src: 'hide', prompt: 'hide', linked: 'hide' },
};
export const PRESET_NAMES = { full: 'Full', compact: 'Compact', minimal: 'Minimal' };
const PRESET_TITLES = {
  full: 'Everything',
  compact: 'Hide related tickets, via, folder, session id, title source, last prompt and how it was filed; deploys and next steps only when they need you',
  minimal: 'Compact, and also hide the Jira summary and the branch; PRs and STG only when they need you',
};

/** @param {'widget'|'web'} kind */
export const defaultCard = (kind) => ({ ...(kind === 'widget' ? CARD_PRESETS.compact : CARD_PRESETS.full) });
/** @param {'widget'|'web'} kind */
export const cardStorageKey = (kind) => (kind === 'widget' ? 'csm-card-view:widget' : 'csm-card-view');

/**
 * A stored choice → a clean one (unknown parts and values dropped; "needs"
 * only for the parts that have it). Nothing stored → the window's default.
 * @param {unknown} raw @param {'widget'|'web'} kind
 * @returns {Record<string, CardChoice>}
 */
export function normalizeCard(raw, kind) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultCard(kind);
  /** @type {Record<string, CardChoice>} */
  const out = {};
  for (const [id, v] of Object.entries(raw)) {
    if (!IDS.has(id)) continue;
    if (v === 'hide' || (v === 'needs' && THREE.has(id))) out[id] = v;
  }
  return out;
}

/** @param {Record<string, CardChoice>} state @param {string} id @returns {CardChoice} */
export const choiceOf = (state, id) => state[id] || 'show';

/** The list's classes for a choice. @param {Record<string, CardChoice>} state */
export function cardClasses(state) {
  const out = [];
  for (const { id } of CARD_ITEMS) {
    const v = choiceOf(state, id);
    if (v === 'hide') out.push(`cv-h-${id}`);
    else if (v === 'needs') out.push(`cv-n-${id}`);
  }
  return out;
}

/** Which preset a choice is, or null (its own mix). @param {Record<string, CardChoice>} state */
export function presetOf(state) {
  for (const [name, p] of Object.entries(CARD_PRESETS)) {
    if (sameCard(p, state)) return name;
  }
  return null;
}

/** How many parts are not simply shown. @param {Record<string, CardChoice>} state */
export const hiddenCount = (state) => CARD_ITEMS.filter(({ id }) => choiceOf(state, id) !== 'show').length;

/** Same choice? @param {Record<string, CardChoice>} a @param {Record<string, CardChoice>} b */
export function sameCard(a, b) {
  return CARD_ITEMS.every(({ id }) => choiceOf(a, id) === choiceOf(b, id));
}

/** Boxes that only hold parts, innermost first: hidden when nothing in them shows. */
const TIDY = ['.sum-line', '.stg-wrap', '.task-prs', '.chip-wrap', '.task-info'];

// ------------------------------------------------------------------ sample
// A made-up task (no real names) built from the list's own classes. The
// card in the tab and every part's picture come from these same pieces.

const ic = (name, cls) => `<svg class="icon${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const prChip = (cls, icon, repo, base, state) => `<a class="pr-chip pr-${cls}">${ic(icon)}<span class="repo">${repo}</span><span class="base">→ ${base}</span><span class="state">${state}</span></a>`;
const prSum = (parts) => `<span class="pr-chip pr-sum">${ic('git-pull-request')}<span class="pts">${parts}</span>${ic('chevron-down', 'cv')}</span>`;
const stgChip = (kind, label) => `<span class="pr-chip pr-sum stg"><span class="lb">STG</span><span class="sg sg-${kind}">${label}</span>${ic('chevron-down', 'cv')}</span>`;
const envLine = (cells) => `<div class="env-wrap"><span class="env-line">${ic('layers')}${cells}</span></div>`;
const cell = (st, env, icon, t) => `<span class="x ${st}"><b>${env}</b>${icon ? ic(icon) : ''}<span class="t">${t}</span></span>`;

/**
 * Each part as it usually looks (`base`) and, for the "Needs me" parts, when
 * it needs the user; `ctx` = the box its CSS expects around it.
 */
export const SAMPLE = {
  rel: { base: `<span class="rel-wrap"><a class="rel-chip">${ic('link')}<span>related ABC-120</span></a></span>`, ctx: 'task-line' },
  sum: { base: '<span class="task-sum">Limit sign-in attempts on the admin page</span>', ctx: 'task-line' },
  prs: {
    base: { full: prChip('draft', 'git-pull-request-draft', 'web #42', 'main', 'Draft') + prChip('merged', 'git-merge', 'web #41', 'develop', 'Merged'), sum: prSum('<span>1 open PR</span><span class="d">· 1 draft</span><span class="d">· 1 merged</span>') },
    needs: { full: prChip('changes', 'git-pull-request', 'web #42', 'main', '2 to answer'), sum: prSum('<span>1 open PR</span><span class="x">· 2 to answer</span>') },
  },
  stg: { base: stgChip('batch', 'In Batch'), needs: stgChip('failed', 'QA Failed') },
  via: { base: `<span class="pr-via">${ic('git-branch')}<span>via ABC-118-sign-in-page</span></span>` },
  dep: {
    base: envLine(cell('on', 'DEV', 'check', '10:48') + cell('on', 'STG', 'check', '09:52') + cell('none', 'PROD', '', 'not yet')),
    needs: envLine(cell('on', 'DEV', 'check', '10:48') + cell('gone', 'STG', 'history', 'removed 22 Dec') + cell('none', 'PROD', '', 'not yet')),
  },
  next: {
    base: `<div class="next wait">${ic('hourglass')}<span class="txt"><b>In Review</b><span>: QA is testing it. Nothing to do yet.</span></span></div>`,
    needs: `<div class="next action">${ic('circle-check')}<span class="txt"><b>In Progress</b><span> on a task branch, and no PR yet. Open the PR.</span></span><span class="btn btn-primary">${ic('play')}<span class="mono">/open-pr</span></span></div>`,
  },
  linked: { base: '<span class="chip-wrap"><span class="key-src sure">linked by you</span></span>', ctx: 'row-meta' },
  folder: { base: `<span class="folder">${ic('folder')}<span>D:\\Code\\web</span></span>`, ctx: 'row-meta' },
  branch: { base: `<span class="branch">${ic('git-branch')}<span class="name">ABC-123-sign-in-limit</span></span>`, ctx: 'row-meta' },
  when: { base: '<span class="when">5m ago</span>', ctx: 'row-meta' },
  id: { base: '<span class="id">1a2b3c4d</span>', ctx: 'row-meta' },
  src: { base: '<span class="src">customName</span>', ctx: 'row-meta' },
  prompt: { base: '<div class="row-preview">/start-task ABC-123</div>' },
};

/** The PR line: chips in a wide list, one summary chip (+ STG) in a narrow one — CSS shows one. */
function prsHtml(v, { via = false, stg = '' } = {}) {
  const p = SAMPLE.prs[v];
  const viaH = via ? SAMPLE.via.base : '';
  const mark = (h) => h.replace(/class="pr-chip/g, 'data-cv="prs" class="pr-chip');
  return `<div class="task-prs full">${viaH}${mark(p.full)}${stg ? `<span class="stg-wrap">${stg}</span>` : ''}</div>`
    + `<div class="task-prs sum"><div class="sum-line">${mark(p.sum)}${stg}</div>${viaH}</div>`;
}

/** The whole sample card: the usual look, with a next step for the user. */
export function sampleCard() {
  const stg = SAMPLE.stg.base.replace('class="pr-chip', 'data-cv="stg" class="pr-chip');
  const next = SAMPLE.next.needs.replace('class="next action"', 'class="next action cv-needs"');
  return '<section class="group task-group">'
    + `<div class="task-head"><div class="task-line"><a class="task-key">${ic('ticket')}<span>ABC-123</span></a>`
    + `<span class="st st-progress">In Progress</span>${SAMPLE.sum.base}${SAMPLE.rel.base}`
    + `<span class="task-repos">${ic('folder')}<span>web</span></span><span class="group-count">1</span></div></div>`
    + `<div class="task-info">${prsHtml('base', { via: true, stg })}${SAMPLE.dep.base}${next}</div>`
    + `<div class="row"><span class="row-star">${ic('star')}</span><div class="row-main">`
    + '<div class="row-title">ABC-123 Limit sign-in attempts</div><div class="row-meta">'
    + '<span class="live-badge idle"><span class="live-dot"></span><span class="live-text">Idle</span></span>'
    + `${SAMPLE.linked.base}${SAMPLE.folder.base}${SAMPLE.branch.base}${SAMPLE.when.base}${SAMPLE.id.base}${SAMPLE.src.base}</div>`
    + `${SAMPLE.prompt.base}</div><span class="row-open" data-mode="open"><span>Open</span>${ic('play')}</span></div>`
    + '</section>';
}

/** One part's picture (`v` = base | needs), in the box its CSS expects. */
export function partHtml(id, v = 'base') {
  if (id === 'prs') return prsHtml(v);
  const s = SAMPLE[id];
  const h = s[v] || s.base;
  return s.ctx ? `<div class="${s.ctx}">${h}</div>` : h;
}

/**
 * The list's classes, and the Cards tab of Task settings.
 * @param {{
 *   kind: 'widget'|'web',
 *   el: (tag: string, cls?: string|null, text?: string) => HTMLElement,
 *   root: () => HTMLElement|null,
 * }} h
 */
export function createCardView(h) {
  const key = cardStorageKey(h.kind);
  let state = defaultCard(h.kind);
  try {
    const s = localStorage.getItem(key);
    if (s != null) state = normalizeCard(JSON.parse(s), h.kind);
  } catch { /* none, or not JSON: the default */ }
  let draft = { ...state };

  /** Classes on a list (or the sample), then the boxes left empty. */
  function applyTo(root, st) {
    if (!root) return;
    for (const c of [...root.classList]) if (/^cv-[hn]-/.test(c)) root.classList.remove(c);
    const cls = cardClasses(st);
    root.classList.add('cv-root', ...cls);
    for (const n of root.querySelectorAll('.cv-empty')) n.classList.remove('cv-empty');
    if (cls.length) tidy(root);
  }

  function tidy(root) {
    const view = root.ownerDocument.defaultView;
    for (const sel of TIDY) {
      for (const n of root.querySelectorAll(sel)) {
        const kids = [...n.children];
        if (kids.length && kids.every((k) => view.getComputedStyle(k).display === 'none')) n.classList.add('cv-empty');
      }
    }
  }

  // ---------------------------------------------------------- the tab

  const { el } = h;
  /** @type {HTMLElement|null} */ let panel = null;
  /** @type {HTMLElement|null} */ let sample = null;
  /** @type {(() => void)|null} */ let onChange = null;
  /** @type {Map<string, { row: HTMLElement, set: (v: CardChoice) => void }>} */
  const rows = new Map();
  /** @type {HTMLButtonElement[]} */ let presetBtns = [];

  function setDraft(next) {
    draft = next;
    paintTab();
    if (onChange) onChange();
  }
  const withChoice = (id, val) => {
    const next = { ...draft };
    if (val === 'show') delete next[id]; else next[id] = val;
    return next;
  };

  /** Markup of our own (SAMPLE: fixed strings), never data. */
  function frag(html) {
    const t = panel.ownerDocument.createElement('template');
    t.innerHTML = html;
    return t.content;
  }

  function build() {
    const sec = el('section', 'set-sec cv-sec');
    const desc = el('p', 'desc', `Which parts of a task card and of its conversations show in the list. Kept for ${h.kind === 'widget' ? 'the widget' : 'this browser'}: the widget and the browser each have their own. The card below is made up, to show the result.`);
    const pre = el('div', 'cv-presets');
    pre.setAttribute('role', 'group');
    pre.setAttribute('aria-label', 'Presets');
    presetBtns = Object.entries(PRESET_NAMES).map(([name, label]) => {
      const b = /** @type {HTMLButtonElement} */ (el('button', 'cv-preset', label));
      b.type = 'button';
      b.dataset.preset = name;
      b.title = PRESET_TITLES[name];
      b.addEventListener('click', () => setDraft({ ...CARD_PRESETS[name] }));
      pre.append(b);
      return b;
    });
    const pv = el('div', 'cv-preview');
    pv.append(el('div', 'cv-group', 'Preview'));
    sample = el('div', 'cv-sample');
    sample.setAttribute('aria-hidden', 'true');
    sample.inert = true;
    sample.append(frag(sampleCard()));
    pv.append(sample);
    sec.append(desc, pre, pv);
    for (const [group, label] of [['task', 'Task'], ['row', 'Conversations']]) {
      sec.append(el('div', 'cv-group', label));
      for (const it of CARD_ITEMS.filter((i) => i.group === group)) sec.append(itemRow(it));
    }
    sec.append(el('p', 'hint', 'Always shown: the task key, its Jira status, whether a conversation is running, and its Open button.'));
    panel.append(sec);
  }

  function itemRow(it) {
    const row = el('div', 'cv-item');
    row.dataset.part = it.id;
    const name = el('div', 'cv-name');
    name.append(el('b', null, it.label), el('span', 'cv-desc', it.desc));
    const pic = el('div', 'cv-pic');
    pic.setAttribute('aria-hidden', 'true');
    pic.inert = true;
    const shot = (v, cap) => {
      const box = el('div', `cv-shot cv-${v}`);
      if (cap) box.append(el('span', 'cv-cap', cap));
      const t = el('div', 'cv-thumb');
      t.append(frag(partHtml(it.id, v)));
      box.append(t);
      return box;
    };
    if (it.three) pic.append(shot('needs', 'When it needs you'), shot('base', 'Otherwise'));
    else pic.append(shot('base'));
    let set;
    const ctl = el('div', 'cv-ctl');
    if (it.three) {
      const seg = el('span', 'cv-tri');
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', it.label);
      const btns = [['show', 'Show', 'Always shown'], ['needs', 'Needs me', `Shown only when ${it.needs}`], ['hide', 'Hide', 'Never shown']].map(([val, txt, tip]) => {
        const b = /** @type {HTMLButtonElement} */ (el('button', null, txt));
        b.type = 'button';
        b.dataset.v = val;
        b.title = tip;
        b.addEventListener('click', () => setDraft(withChoice(it.id, val)));
        seg.append(b);
        return b;
      });
      ctl.append(seg);
      set = (v) => { for (const b of btns) { const on = b.dataset.v === v; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); } };
    } else {
      const sw = el('label', 'switch');
      const box = /** @type {HTMLInputElement} */ (el('input'));
      box.type = 'checkbox';
      box.setAttribute('aria-label', `Show ${it.label}`);
      box.addEventListener('change', () => setDraft(withChoice(it.id, box.checked ? 'show' : 'hide')));
      const track = el('span', 'switch-track');
      track.append(el('span', 'switch-knob'));
      sw.append(box, track);
      ctl.append(sw);
      set = (v) => { box.checked = v !== 'hide'; };
    }
    if (it.needs) name.append(el('span', 'cv-desc cv-needs-note', `Needs me: only when ${it.needs}.`));
    row.append(name, ctl, pic);
    rows.set(it.id, { row, set });
    return row;
  }

  function paintTab() {
    if (!sample) return;
    const cur = presetOf(draft);
    for (const b of presetBtns) {
      const on = b.dataset.preset === cur;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
    for (const [id, r] of rows) {
      const v = choiceOf(draft, id);
      r.set(v);
      r.row.dataset.v = v;
    }
    applyTo(sample, draft);
  }

  return {
    /** Paint a list with the saved choice. */
    apply(root = h.root()) { applyTo(root, state); },
    /**
     * Task settings opened: build the tab once (in `p`), from what is saved.
     * @param {HTMLElement} p @param {() => void} changed  a choice was made
     */
    opened(p, changed) {
      onChange = changed;
      if (!panel) { panel = p; build(); }
      draft = { ...state };
      paintTab();
    },
    /** The tab has a change not saved yet. */
    changed: () => !sameCard(draft, state),
    /** Save: keep the tab's choice and paint the list with it. */
    commit() {
      if (sameCard(draft, state)) return false;
      state = normalizeCard(draft, h.kind);
      try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* private mode: this page only */ }
      applyTo(h.root(), state);
      return true;
    },
    state: () => ({ ...state }),
  };
}
