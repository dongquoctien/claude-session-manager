import path from 'node:path';
import {
  readState,
  updateState,
  readPlanFile,
  parsePlan,
  planPreviewLines,
  planStates,
  planSuggestions,
  localDate,
  cachedBranches,
  cachedCwds,
  cachedTyped,
  buildFirstCommand,
  parseTaskInput,
  doneInMarks,
  capDoneIn,
} from '@csm/core';

/** Biggest pasted list kept (characters). */
export const PLAN_PASTE_MAX = 64 * 1024;
/** Conversations suggested in the popup, at most. */
const MAX_SUGGESTIONS = 5;
/** Conversations kept as "never suggest", at most (the oldest go first). */
export const PLAN_NEVER_MAX = 100;

/** Session ids the user chose "Never suggest" for (csm-state `planNever`). */
function neverIds(st = readState()) {
  return Array.isArray(st.planNever) ? st.planNever.filter((x) => typeof x === 'string') : [];
}

/** "drafts\2026-03-02-morning.md": a file's folder + name, for the popup. */
function shortPath(p) {
  if (!p) return '';
  return [path.basename(path.dirname(p)), path.basename(p)].filter(Boolean).join(path.sep);
}

/**
 * "Today's plan" for the agent: the day's list (file from the settings, or
 * the text pasted today), each ticket's state against the conversations, and
 * what the user marked in the popup today (csm-state `planDay`) — except
 * "Done in another conversation", kept across days (`doneIn`). Read-only
 * towards the plan file and Jira.
 * @param {{ taskService: ReturnType<typeof import('./taskService.js').createTaskService>, now?: () => number }} deps
 */
export function createPlanService(deps) {
  const { taskService } = deps;
  const now = deps.now || Date.now;

  /** Today's marks from the state (null when they are another day's). */
  function dayState(st = readState()) {
    const d = st.planDay;
    if (!d || typeof d !== 'object' || d.date !== localDate(now())) return null;
    return {
      date: d.date,
      parked: Array.isArray(d.parked) ? d.parked.filter((k) => typeof k === 'string') : [],
      dismissed: Array.isArray(d.dismissed) ? d.dismissed.filter((k) => typeof k === 'string') : [],
      paste: d.paste && typeof d.paste.text === 'string' ? d.paste : null,
    };
  }

  /** Change today's marks (yesterday's are dropped first). */
  function updateDay(fn) {
    return updateState((st) => {
      const today = localDate(now());
      if (!st.planDay || st.planDay.date !== today) {
        // Up to 0.9.1 "Done in" lived here and went with the day: keep it.
        if (st.planDay && st.planDay.doneIn) { st.doneIn = capDoneIn(doneInMarks(st)); }
        st.planDay = { date: today, parked: [], dismissed: [], paste: null };
      }
      st.planDay.parked = Array.isArray(st.planDay.parked) ? st.planDay.parked : [];
      st.planDay.dismissed = Array.isArray(st.planDay.dismissed) ? st.planDay.dismissed : [];
      fn(st.planDay);
    });
  }

  /**
   * The source and its parsed list.
   * @param {import('@csm/core').Settings} settings
   */
  function read(settings) {
    const date = localDate(now());
    const day = dayState();
    const r = readPlanFile(settings.plan.files, date);
    let source = r.source;
    if (!source && day && day.paste && day.paste.text) {
      source = { kind: 'paste', index: -1, path: null, at: Number(day.paste.at) || 0, text: day.paste.text };
    }
    const parsed = source ? parsePlan(source.text, settings.projectKeys) : { items: [], after: [], mentions: [], lines: [] };
    return { date, day, files: r.files, source, parsed };
  }

  /** Keys of today's plan (for the Jira refresh), without the states. */
  function keys(settings) {
    if (!settings.plan.showButton && !settings.plan.files.length) return [];
    return read(settings).parsed.items.map((i) => i.key);
  }

  /**
   * The /api/plan answer.
   * @param {import('@csm/core').Settings} settings
   * @param {import('@csm/core').Session[]} sessions
   */
  function info(settings, sessions) {
    const { date, day, files, source, parsed } = read(settings);
    const st = planStates({
      items: parsed.items,
      sessions,
      projectKeys: settings.projectKeys,
      rollup: taskService.rollupOf,
      branchesOf: cachedBranches,
      cwdsOf: cachedCwds,
      day,
      doneIn: doneInMarks(readState()),
      now: now(),
    });
    // Conversations where the user typed keys of tickets not started today
    // (the popup suggests counting them there; nothing is counted unasked).
    const suggestions = planSuggestions({ items: st.items, sessions, typedOf: cachedTyped, day, never: neverIds(), now: now() })
      .slice(0, MAX_SUGGESTIONS)
      .map((s) => ({ ...s, cwd: s.cwd || null }));
    const folder = taskService.startFolder(settings, null, sessions);
    const items = st.items.map((it) => {
      const issue = taskService.issueOf(it.key);
      return {
        ...it,
        issue: issue ? { summary: issue.summary, status: issue.status, statusCategory: issue.statusCategory, type: issue.type, priority: issue.priority || null } : null,
        // Start runs the task command (Task settings) in a new session.
        command: buildFirstCommand(settings, { kind: 'todo' }, it.key),
        linkable: parseTaskInput(it.key, settings.projectKeys) === it.key,
      };
    });
    // Which top-level ticket of the plan a conversation shows under in the
    // "Today's plan" list filter (the first one it counts for).
    const bySession = {};
    for (const it of items) {
      const top = it.parent || it.key;
      for (const id of it.sessions) if (!(id in bySession)) bySession[id] = top;
    }
    return {
      date,
      configured: settings.plan.files.length > 0,
      showButton: settings.plan.showButton,
      remind: settings.plan.remind ? settings.plan.remindAt : null,
      source: source ? {
        kind: source.kind,
        index: source.index,
        name: source.kind === 'paste' ? 'pasted' : shortPath(source.path),
        path: source.path,
        at: source.at,
        folder: source.kind === 'file' ? path.basename(path.dirname(source.path)) : null,
      } : null,
      files: files.map((f) => ({ path: f.path, exists: f.exists })),
      canPaste: !source || source.kind === 'paste',
      items,
      counts: st.counts,
      suggestions,
      after: parsed.after,
      mentions: parsed.mentions,
      folder,
      hasCommand: !!settings.taskCommand,
      bySession,
      jira: taskService.jiraState(),
      checkedAt: now(),
    };
  }

  /**
   * Task settings: what each file in a list being edited would give today
   * (only .md / .txt full paths are looked at), and how the first one that
   * exists is read. Also the conversations never suggested (titles from the
   * last scan; one deleted since says so).
   * @param {string[]} list
   * @param {import('@csm/core').Settings} settings
   * @param {import('@csm/core').Session[]} [sessions]
   */
  function check(list, settings, sessions = []) {
    const date = localDate(now());
    const tpl = (Array.isArray(list) ? list : []).filter((x) => typeof x === 'string').slice(0, 5).map((s) => s.slice(0, 300));
    const r = readPlanFile(tpl, date);
    const out = r.files.map((f, i) => ({ template: tpl[i], path: f.path, valid: !!f.path, exists: f.exists, count: null }));
    let preview = null;
    if (r.source) {
      const parsed = parsePlan(r.source.text, settings.projectKeys);
      out[r.source.index].count = parsed.items.length;
      preview = planPreviewLines(r.source.text, settings.projectKeys);
    }
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const never = neverIds().map((id) => ({ id, title: byId.has(id) ? byId.get(id).title : null }));
    return { date, files: out, preview, used: r.source ? r.source.index : -1, never };
  }

  /** Is `key` a ticket of today's plan? */
  function has(settings, key) {
    return read(settings).parsed.items.some((i) => i.key === key);
  }

  return {
    info,
    keys,
    check,
    has,
    read,
    /** "Nothing for me today" on / off. */
    park: (key, on) => updateDay((d) => {
      d.parked = d.parked.filter((k) => k !== key);
      if (on) d.parked.push(key);
    }),
    /**
     * "Done in another conversation": that conversation counts for these
     * tickets, from now on (null = undo). Kept across days: From Jira and
     * later days' plans count it too. Today's (0.9.1) marks move along.
     */
    doneIn: (keys, id) => updateState((st) => {
      const marks = doneInMarks(st);
      for (const key of [].concat(keys)) {
        if (id) marks[key] = { id, at: now() };
        else delete marks[key];
      }
      st.doneIn = capDoneIn(marks);
      if (st.planDay && typeof st.planDay === 'object') delete st.planDay.doneIn;
    }),
    /** The marks, ticket key → { id, at }. */
    doneInMarks: () => doneInMarks(readState()),
    /** ✕ on a suggestion: don't suggest that conversation again today. */
    dismiss: (id) => updateDay((d) => {
      if (!d.dismissed.includes(id)) d.dismissed.push(id);
    }),
    /**
     * "Never suggest this conversation" (on) or suggest it again (off);
     * `id` null + off = suggest them all again. Kept across days.
     * @param {string|null} id
     * @param {boolean} on
     */
    never: (id, on) => updateState((st) => {
      let list = neverIds(st).filter((x) => x !== id);
      if (on && id) list.push(id);
      else if (!id) list = [];
      st.planNever = list.slice(-PLAN_NEVER_MAX);
    }),
    neverIds: () => neverIds(),
    /** Today's list pasted into the page (kept until midnight; '' = forget it). */
    paste: (text) => updateDay((d) => {
      d.paste = text ? { text: text.slice(0, PLAN_PASTE_MAX), at: now() } : null;
    }),
  };
}
