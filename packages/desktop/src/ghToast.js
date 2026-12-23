/**
 * What the desktop app's GitHub notifications say — pure, no Electron
 * (tested in test/ghToast.test.js). Events come from GET /api/activity.
 * Other people's text (comments, names) only ever goes in as text: escaped
 * for the toast XML, never markup; buttons only ever open https://github.com.
 */

/** Notify me › GitHub: the kinds of Task settings › GitHub activity. */
export const GH_KINDS = [
  ['comment', 'Comments on my PRs'],
  ['approve', 'Approvals of my PRs'],
  ['merge', 'My PRs merged into the release branch'],
  ['resolve', 'My comments resolved'],
  ['reply', 'Replies to my comments'],
  ['reviewedMerge', 'PRs I reviewed merged'],
  ['reset', 'A reset takes my ticket out of an environment'],
];

/** "oh-api #12" */
const ghPr = (e) => `${String(e.repo).split('/').pop()} #${e.number}`;
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * What a GitHub notification says (title, body, a small line, a button).
 * Pure: tested. Other people's text is only ever text here.
 * @param {*} e  an event of GET /api/activity
 * @returns {{ title: string, body: string, sub: string, button: { label: string, url: string }|null }}
 */
export function ghToastText(e) {
  const n = e.count || 1;
  const pr = ghPr(e);
  const task = [e.key, e.title && e.key && String(e.title).toUpperCase().startsWith(e.key) ? String(e.title).slice(e.key.length).replace(/^[\s:·|/_-]+/, '') : e.title].filter(Boolean).join(' ');
  const gh = (u) => (/^https:\/\/github\.com\//.test(u || '') ? u : null);
  const open = gh(e.url) || gh(e.prUrl);
  let title;
  let body = clip(task, 140);
  let sub = '';
  let button = open ? { label: 'Open on GitHub', url: open } : null;
  switch (e.kind) {
    case 'comment':
      title = e.sub === 'review' ? `${e.by} reviewed ${pr}` : e.sub === 'reply' ? `${e.by} replied in a thread on ${pr}` : `${e.by} commented on ${pr}`;
      if (n > 1) title += ` (${n})`;
      body = clip(e.text, 180) || body;
      sub = [e.key, e.blocking ? 'needs your answer' : `to ${e.base}`].filter(Boolean).join(' · ');
      break;
    case 'approve':
      title = e.sub === 'dismissed' ? `${e.by}'s approval of ${pr} was dismissed` : `${e.by} approved ${pr}`;
      sub = `to ${e.base}`;
      break;
    case 'merge':
      title = `${pr} merged into ${e.base}`;
      sub = e.by ? `by ${e.by}` : '';
      button = gh(e.prUrl) ? { label: 'Open on GitHub', url: e.prUrl } : null;
      break;
    case 'resolve':
      title = e.mine ? `${e.by} resolved ${n > 1 ? `${n} threads` : 'a thread'} on ${pr}` : `${e.by} resolved ${n > 1 ? `${n} of your comments` : 'your comment'}`;
      body = clip(`${e.mine ? '' : `${pr} · `}${task}${e.text ? ` · ${e.text}` : ''}`, 180);
      sub = e.mine ? 'Your PR' : 'A PR you reviewed';
      if (gh(e.changesUrl)) button = { label: 'Changes since your review', url: e.changesUrl };
      break;
    case 'reply':
      title = `${e.by} replied to your comment`;
      body = clip(e.text, 180) || body;
      sub = `${pr} · a PR you reviewed`;
      break;
    case 'reviewedMerge':
      title = `${pr} you reviewed was merged into ${e.base}`;
      sub = e.by ? `by ${e.by}` : '';
      button = gh(e.prUrl) ? { label: 'Open on GitHub', url: e.prUrl } : null;
      break;
    case 'reset':
      // A reset of an environment's branch took the ticket out of it.
      title = `${e.base} was reset: ${e.key || 'a ticket of yours'} was taken out`;
      body = clip(`${e.by ? `${e.by} reset ${e.base}` : `${e.base} was reset`}${e.env ? ` (${e.env})` : ''}. ${task}`, 180);
      sub = String(e.repo).split('/').pop();
      button = gh(e.url) ? { label: 'Branch activity', url: e.url } : null;
      break;
    default:
      title = pr;
  }
  return { title: clip(title, 120), body, sub, button };
}

/** XML-escape (toast text and attribute values). */
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/**
 * A Windows toast with a button that opens GitHub in the default browser
 * (protocol activation: Windows opens the URL itself). A click on the toast
 * goes to the app (the list, at that event). Every value is escaped.
 * @param {ReturnType<typeof ghToastText>} t
 */
export function ghToastXml(t) {
  return '<toast activationType="foreground" launch="csm-github">'
    + '<visual><binding template="ToastGeneric">'
    + `<text>${xmlEsc(t.title)}</text>`
    + (t.body ? `<text>${xmlEsc(t.body)}</text>` : '')
    + (t.sub ? `<text placement="attribution">${xmlEsc(t.sub)}</text>` : '')
    + '</binding></visual>'
    + (t.button ? `<actions><action content="${xmlEsc(t.button.label)}" activationType="protocol" arguments="${xmlEsc(t.button.url)}"/></actions>` : '')
    + '<audio silent="true"/></toast>';
}

/** "2 approvals, 1 review to answer, 2 merged" for one notification of many. */
export function ghBreakdown(list) {
  const words = {
    answer: ['review to answer', 'reviews to answer'], reset: ['ticket taken out by a reset', 'tickets taken out by a reset'], comment: ['comment', 'comments'], approve: ['approval', 'approvals'],
    merge: ['merged', 'merged'], resolve: ['comment of yours resolved', 'comments of yours resolved'], reply: ['reply', 'replies'],
    reviewedMerge: ['PR you reviewed merged', 'PRs you reviewed merged'],
  };
  const c = new Map();
  for (const e of list) {
    const k = e.kind === 'comment' && e.blocking ? 'answer' : e.kind;
    c.set(k, (c.get(k) || 0) + (e.kind === 'resolve' ? e.count || 1 : 1));
  }
  // What needs the user first, in a fixed order.
  return Object.keys(words).filter((k) => c.has(k)).map((k) => `${c.get(k)} ${words[k][c.get(k) === 1 ? 0 : 1]}`).join(', ');
}
