/**
 * What the desktop app's GitHub notifications say — pure, no Electron
 * (tested in test/ghToast.test.js). Events come from GET /api/activity.
 * Other people's text (comments, names) only ever goes in as text: escaped
 * for the toast XML, never markup; buttons only ever open https://github.com
 * or, for a Jira comment, a ticket page of the Jira site (/browse/<KEY>) the
 * agent built from the saved settings.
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
  ['fixOn', 'My fix is on DEV / STG'],
  ['ready', 'A ticket I watch is ready to release'],
  ['qaFail', 'QA reports a failure'],
  ['jiraAsk', 'Someone asks me something'],
  ['qaPass', 'QA passes'],
  ['jiraMention', 'Someone mentions me, nothing asked'],
  ['auto', 'Auto: a ticket waits for me, a round starts'],
];
/** The Jira comment kinds of GH_KINDS (their own heading in Notify me). */
export const JIRA_TOAST_KINDS = ['qaFail', 'jiraAsk', 'qaPass', 'jiraMention'];

/** A Jira ticket page (a comment of it): https, /browse/<KEY>, nothing else. */
export const isJiraUrl = (u) => /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/browse\/[A-Z][A-Z0-9]{1,9}-\d{1,7}(\?focusedCommentId=\d{1,15})?$/.test(String(u || ''));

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
    case 'qaFail':
      title = `QA ${e.result === 'blocked' ? 'could not test' : e.result === 'incomplete' ? 'did not finish testing' : 'failed'} · ${e.key}`;
      body = clip(`${e.by}: ${e.text || 'see the comment'}`, 180);
      sub = [e.env ? String(e.env).toUpperCase() : '', clip(task, 80)].filter(Boolean).join(' · ');
      button = isJiraUrl(e.url) ? { label: 'Open in Jira', url: e.url } : null;
      break;
    case 'jiraAsk':
      title = `${e.by}${e.role && e.role !== 'QA' ? ` (${e.role})` : ''} asked you · ${e.key}`;
      body = clip(e.text || task, 180);
      sub = e.due ? `Reply by ${new Date(e.due).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}` : clip(task, 80);
      button = isJiraUrl(e.url) ? { label: 'Open in Jira', url: e.url } : null;
      break;
    case 'qaPass':
      title = `QA passed · ${e.key}`;
      body = clip(`${e.by}: ${e.text || 'passed'}`, 180);
      sub = clip(task, 80);
      button = isJiraUrl(e.url) ? { label: 'Open in Jira', url: e.url } : null;
      break;
    case 'jiraMention':
      title = `${e.by} mentioned you · ${e.key}`;
      body = clip(e.text || task, 180);
      sub = clip(task, 80);
      button = isJiraUrl(e.url) ? { label: 'Open in Jira', url: e.url } : null;
      break;
    case 'fixOn':
      // Every commit of the fix is deployed there: QA can test again.
      title = `Fix on ${e.env || e.base} · ${e.key || 'your ticket'}`;
      body = clip(`${e.text ? `${e.text}. ` : ''}Ask QA to test again. ${task}`, 180);
      sub = String(e.repo).split('/').pop();
      button = gh(e.url) ? { label: 'The deploy run', url: e.url } : null;
      break;
    case 'ready':
      title = `${e.key || 'A ticket you watch'} is ${e.text || 'ready to release'}`;
      body = clip(`${e.number ? `Post ${pr} for review. ` : ''}${task}`, 180);
      sub = 'Watched';
      break;
    case 'auto':
      // Auto (today's tickets in background sessions): waits / round / done.
      title = clip(e.text || `Auto · ${e.key || ''}`, 120);
      body = e.what === 'asks' ? 'Click to answer it in csm; the other tickets go on.' : e.what === 'waiting' ? 'Open its tab in the csm-auto window to answer.' : '';
      sub = 'Auto';
      button = null;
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
    qaFail: ['QA failure', 'QA failures'], jiraAsk: ['question for you', 'questions for you'],
    answer: ['review to answer', 'reviews to answer'], reset: ['ticket taken out by a reset', 'tickets taken out by a reset'], fixOn: ['fix deployed', 'fixes deployed'], ready: ['ticket ready to release', 'tickets ready to release'], comment: ['comment', 'comments'], approve: ['approval', 'approvals'],
    merge: ['merged', 'merged'], resolve: ['comment of yours resolved', 'comments of yours resolved'], reply: ['reply', 'replies'],
    reviewedMerge: ['PR you reviewed merged', 'PRs you reviewed merged'],
    qaPass: ['QA pass', 'QA passes'], jiraMention: ['mention', 'mentions'], auto: ['Auto update', 'Auto updates'],
  };
  const c = new Map();
  for (const e of list) {
    const k = e.kind === 'comment' && e.blocking ? 'answer' : e.kind;
    c.set(k, (c.get(k) || 0) + (e.kind === 'resolve' ? e.count || 1 : 1));
  }
  // What needs the user first, in a fixed order.
  return Object.keys(words).filter((k) => c.has(k)).map((k) => `${c.get(k)} ${words[k][c.get(k) === 1 ? 0 : 1]}`).join(', ');
}
