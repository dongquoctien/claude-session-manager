/**
 * Task settings in tabs. The form was one long page (4,672px in a browser,
 * 6,730px in the widget, for ~750px on screen). Now nine tabs: the dialog
 * keeps one size and only the tab's content scrolls; one Save for all of
 * them, and a dot on every tab with a change that is not saved yet.
 */

/**
 * Which settings each tab holds (a test checks that every setting is in
 * exactly one): how a tab knows it has unsaved changes, and where a field
 * the agent refused is.
 * @type {Record<string, (s: any) => any>}
 */
export const TAB_SETTINGS = {
  tasks: (s) => [s.jiraSite, s.projectKeys, s.keySources, s.taskCommand, s.routines],
  jira: (s) => [s.jiraEmail, s.finishedStatuses, s.refreshMinutes, s.refreshOnIdle, s.jiraFilters, s.skipProjects, s.queueHideStarted, s.queueInMenu],
  today: (s) => [s.plan],
  github: (s) => [s.githubRepos, s.githubLogin, s.prMinutes, s.rules.developBranch, s.rules.masterBranch, s.reviewRemindDays, s.approvalsNeeded, s.skipPrLabels, s.chat],
  deploys: (s) => [s.deploys, s.batch],
  next: (s) => [s.rules.inProgress, s.rules.merged, s.rules.inReview, s.rules.ready, s.rules.released, s.rules.commands],
  notify: (s) => [s.activity, s.comments],
  staging: (s) => [s.staging],
  // Cards: kept in this window (cardView.js), not in the settings file.
  cards: () => [],
  app: (s) => [s.terminalColors, s.terminalSchemes, s.terminalTabs, s.quiet],
  auto: (s) => [s.auto],
};
export const TAB_NAMES = { tasks: 'Tasks', jira: 'Jira', today: 'Today', github: 'GitHub', deploys: 'Deploys', next: 'Next step', notify: 'Notify', staging: 'Staging', cards: 'Cards', app: 'App', auto: 'Auto' };

/**
 * Tabs whose settings differ.
 * @param {any} a @param {any} b  settings objects of the same shape
 * @returns {string[]}
 */
export function changedTabs(a, b) {
  return Object.keys(TAB_SETTINGS).filter((id) => JSON.stringify(TAB_SETTINGS[id](a)) !== JSON.stringify(TAB_SETTINGS[id](b)));
}

const LAST_KEY = 'csm-settings-tab';

/**
 * @param {HTMLElement} form       the dialog
 * @param {{ collect: () => any, extra?: () => string[] }} o  the settings as the
 *   form has them now; tabs with something typed that is not a setting (the token)
 */
export function createSettingsTabs(form, o) {
  const tabs = [...form.querySelectorAll('.st-tab')];
  const panels = [...form.querySelectorAll('.st-panel')];
  const body = form.querySelector('.st-body');
  const note = form.querySelector('.st-chg');
  let base = null;
  let timer = null;

  function select(id, focus = false) {
    const t = tabs.find((x) => x.dataset.tab === id) || tabs[0];
    for (const x of tabs) {
      x.setAttribute('aria-selected', String(x === t));
      x.tabIndex = x === t ? 0 : -1;
    }
    for (const p of panels) p.hidden = p.dataset.panel !== t.dataset.tab;
    body.scrollTop = 0;
    if (focus) t.focus();
    try { localStorage.setItem(LAST_KEY, t.dataset.tab); } catch { /* private window */ }
  }
  const last = () => { try { return localStorage.getItem(LAST_KEY); } catch { return null; } };

  /** Tabs with a change not saved yet. */
  const changes = () => (base ? [...new Set([...changedTabs(base, o.collect()), ...(o.extra ? o.extra() : [])])] : []);

  function paint() {
    timer = null;
    if (!base) return;
    const ch = changes();
    for (const t of tabs) {
      const has = ch.includes(t.dataset.tab);
      const dot = t.querySelector('.chg');
      if (has && !dot) {
        const d = document.createElement('span');
        d.className = 'chg';
        d.title = 'Changed, not saved yet';
        t.append(d);
      } else if (!has && dot) dot.remove();
    }
    note.hidden = !ch.length;
    note.textContent = ch.length ? `Not saved yet: ${tabs.filter((t) => ch.includes(t.dataset.tab)).map((t) => TAB_NAMES[t.dataset.tab]).join(', ')}` : '';
  }
  /** Look for changes once the event that may have made one is done. */
  const soon = () => { if (!timer) timer = setTimeout(paint, 60); };
  for (const ev of ['input', 'change', 'click', 'keyup', 'drop', 'dragend']) body.addEventListener(ev, soon);

  for (const t of tabs) t.addEventListener('click', () => select(t.dataset.tab));
  form.querySelector('.st-tabs').addEventListener('keydown', (e) => {
    const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    select(tabs[(to + tabs.length) % tabs.length].dataset.tab, true);
  });

  return {
    select,
    /** The dialog was filled: nothing is changed yet. `id` = the tab to show, else the last one used. */
    opened(id) {
      base = o.collect();
      select(id || last() || 'tasks');
      paint();
    },
    closed() { base = null; },
    paint: soon,
    changes,
    current: () => (tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0]).dataset.tab,
  };
}
