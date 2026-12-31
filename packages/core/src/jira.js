/**
 * Read-only Jira Cloud client: GET requests to the configured site only.
 * Nothing here can change a ticket. Credentials go in the Authorization
 * header of requests to that one host; redirects are not followed, so they
 * can't be carried anywhere else.
 */

const FIELDS = 'summary,status,issuetype,parent,issuelinks,priority,updated,reporter,duedate';
const BATCH = 50;

/**
 * @typedef {Object} JiraIssue
 * @property {string} key
 * @property {string} summary
 * @property {string|null} status
 * @property {string|null} statusCategory   new | indeterminate | done
 * @property {string|null} type
 * @property {string|null} priority
 * @property {boolean} subtask
 * @property {{ key: string, summary: string, status: string|null, type: string|null }|null} parent
 * @property {{ key: string, type: string }[]} links   related issues (relates / blocks / clones…)
 * @property {string|null} updated   when anything on it last changed (a new comment too): Jira's own string
 * @property {{ id: string, name: string }|null} reporter
 * @property {string|null} due   Jira's due date, YYYY-MM-DD (a date, no time)
 */

/** @param {*} f issue.fields @returns {Omit<JiraIssue,'key'>} */
function shape(key, f) {
  f = f || {};
  const parent = f.parent && f.parent.key ? {
    key: f.parent.key,
    summary: (f.parent.fields && f.parent.fields.summary) || '',
    status: (f.parent.fields && f.parent.fields.status && f.parent.fields.status.name) || null,
    type: (f.parent.fields && f.parent.fields.issuetype && f.parent.fields.issuetype.name) || null,
  } : null;
  const links = [];
  for (const l of Array.isArray(f.issuelinks) ? f.issuelinks : []) {
    const other = l.outwardIssue || l.inwardIssue;
    if (other && other.key) links.push({ key: other.key, type: (l.type && l.type.name) || 'related' });
  }
  return {
    key,
    summary: typeof f.summary === 'string' ? f.summary : '',
    status: (f.status && f.status.name) || null,
    statusCategory: (f.status && f.status.statusCategory && f.status.statusCategory.key) || null,
    type: (f.issuetype && f.issuetype.name) || null,
    priority: (f.priority && typeof f.priority.name === 'string' && f.priority.name) || null,
    subtask: !!(f.issuetype && f.issuetype.subtask),
    parent,
    links: links.slice(0, 10),
    updated: typeof f.updated === 'string' ? f.updated.slice(0, 40) : null,
    reporter: f.reporter && typeof f.reporter.accountId === 'string' && /^[A-Za-z0-9:_-]{6,128}$/.test(f.reporter.accountId)
      ? { id: f.reporter.accountId, name: String(f.reporter.displayName || '').slice(0, 80) } : null,
    due: dueOf(f),
  };
}

/** Jira's `duedate` when it is a plain YYYY-MM-DD date, else null. */
const dueOf = (f) => (typeof f.duedate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f.duedate) ? f.duedate : null);

/**
 * One GET to the site. Throws an Error with `.status` on HTTP errors.
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string} pathAndQuery  starts with /rest/api/3/
 */
export async function jiraGet(cred, pathAndQuery, deps = {}) {
  const url = new URL(pathAndQuery, cred.site);
  if (url.origin !== new URL(cred.site).origin || !url.pathname.startsWith('/rest/api/3/')) {
    throw new Error('refusing a request outside the Jira API of the configured site');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs || 10000);
  try {
    const res = await (deps.fetch || fetch)(url, {
      method: 'GET',
      redirect: 'manual',
      signal: ctrl.signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`${cred.email}:${cred.token}`).toString('base64')}`,
      },
    });
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(res.status === 401 || res.status === 403
        ? 'Jira refused the email / token'
        : res.status >= 300 && res.status < 400 ? 'Jira redirected the request (check the site address)' : `Jira answered HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Jira did not answer within 10s');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Summary / status / type / parent / links for these keys.
 * Batches of 50 through `search/jql`; a batch Jira rejects (HTTP 400: one of
 * its keys does not exist) is retried key by key, and missing keys are left out.
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string[]} keys
 * @returns {Promise<Map<string, JiraIssue>>}
 */
export async function fetchIssues(cred, keys, deps = {}) {
  return byKeys(cred, keys, FIELDS, shape, deps);
}

/**
 * When each of these tickets last changed (Jira's `updated`, a new comment
 * too): one `search/jql` per 50 keys, nothing else read.
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string[]} keys
 * @returns {Promise<Map<string, string|null>>}
 */
export async function fetchUpdated(cred, keys, deps = {}) {
  return byKeys(cred, keys, 'updated', (key, f) => (f && typeof f.updated === 'string' ? f.updated.slice(0, 40) : null), deps);
}

/**
 * Title and assignee of tickets of any project (the message before a deploy).
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string[]} keys
 * @returns {Promise<Map<string, { summary: string, who: string }>>}
 */
export async function fetchOwners(cred, keys, deps = {}) {
  const line = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
  return byKeys(cred, keys, 'summary,assignee', (k, f) => ({ summary: line(f && f.summary, 200), who: line(f && f.assignee && f.assignee.displayName, 60) }), deps);
}

/** {@link fetchIssues} for any fields: `shapeOf(key, fields)` makes each entry. */
async function byKeys(cred, keys, fields, shapeOf, deps) {
  const out = new Map();
  const list = [...new Set(keys)].filter((k) => /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(k));
  for (let i = 0; i < list.length; i += BATCH) {
    const chunk = list.slice(i, i + BATCH);
    const jql = `key in (${chunk.join(',')})`;
    try {
      const data = await jiraGet(cred, `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=${BATCH}`, deps);
      for (const it of Array.isArray(data.issues) ? data.issues : []) {
        if (it && it.key) out.set(it.key, shapeOf(it.key, it.fields));
      }
    } catch (err) {
      if (err.status !== 400) throw err;
      for (const key of chunk) {
        try {
          const it = await jiraGet(cred, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`, deps);
          if (it && it.key) out.set(key, shapeOf(it.key, it.fields));
        } catch (e) {
          if (e.status !== 404 && e.status !== 400) throw e;
        }
      }
    }
  }
  return out;
}

/** Custom fields that name who tests or works along, by their title (each project has its own). */
const PERSON_FIELD_RE = /^(co[- ]?workers?|testers?|qa( (tester|owner|assignee|pic))?)$/i;

/**
 * Ids of the people fields a ticket's tester can be in, next to Reporter:
 * custom fields called Coworkers, Tester, QA… GET /rest/api/3/field.
 * @param {{ site: string, email: string, token: string }} cred
 * @returns {Promise<string[]>}
 */
export async function fetchPersonFields(cred, deps = {}) {
  const list = await jiraGet(cred, '/rest/api/3/field', deps);
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && /^customfield_\d{1,9}$/.test(f.id) && PERSON_FIELD_RE.test(String(f.name || '').trim()))
    .map((f) => f.id).slice(0, 20);
}

/**
 * What the staging sheet takes from a ticket: due date, priority, and the
 * names of its Reporter and of the people in `personFields`.
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string[]} keys
 * @param {string[]} [personFields]  fetchPersonFields
 * @returns {Promise<Map<string, { due: string|null, priority: string|null, people: string[] }>>}
 */
export async function fetchTicketFacts(cred, keys, personFields = [], deps = {}) {
  const ids = personFields.filter((id) => /^customfield_\d{1,9}$/.test(id));
  return byKeys(cred, keys, ['duedate', 'priority', 'reporter', ...ids].join(','), (key, f) => {
    f = f || {};
    const people = [];
    const take = (v) => {
      if (Array.isArray(v)) v.forEach(take);
      else if (v && typeof v === 'object') take(v.displayName || v.name || v.value);
      else if (typeof v === 'string' && v.trim()) people.push(v.trim().slice(0, 100));
    };
    for (const id of ['reporter', ...ids]) take(f[id]);
    return {
      due: dueOf(f),
      priority: (f.priority && typeof f.priority.name === 'string' && f.priority.name) || null,
      people: people.slice(0, 30),
    };
  }, deps);
}

const QUEUE_FIELDS = 'summary,status,issuetype,parent,priority,duedate';
const QUEUE_PAGE = 100;
const QUEUE_PAGES = 3;

/**
 * @typedef {Object} QueueIssue  a ticket of a saved filter ("From Jira")
 * @property {string} key
 * @property {string} project   key prefix (ABC of ABC-12)
 * @property {string} summary
 * @property {string|null} status
 * @property {string|null} statusCategory
 * @property {string|null} type
 * @property {string|null} priority
 * @property {string|null} due      YYYY-MM-DD
 * @property {string|null} parent   parent key (a sub-task's task)
 */

/** @returns {QueueIssue} */
function shapeQueue(key, f) {
  const base = shape(key, f);
  f = f || {};
  return {
    key,
    project: key.split('-')[0],
    summary: base.summary,
    status: base.status,
    statusCategory: base.statusCategory,
    type: base.type,
    priority: (f.priority && typeof f.priority.name === 'string' && f.priority.name) || null,
    due: dueOf(f),
    parent: base.parent ? base.parent.key : null,
  };
}

/**
 * A saved filter's name. GET /rest/api/3/filter/<id> (the account must be
 * allowed to see it).
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string} id  digits
 * @returns {Promise<{ id: string, name: string }>}
 */
export async function fetchFilter(cred, id, deps = {}) {
  if (!/^\d{1,12}$/.test(String(id))) throw new Error('not a filter number');
  const f = await jiraGet(cred, `/rest/api/3/filter/${id}`, deps);
  return { id: String(id), name: f && typeof f.name === 'string' ? f.name.slice(0, 100) : '' };
}

/**
 * The tickets of a saved filter: `search/jql` with `filter = <id>`, page
 * after page (at most 300 tickets).
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string} id  digits
 * @returns {Promise<QueueIssue[]>}
 */
export async function searchFilter(cred, id, deps = {}) {
  if (!/^\d{1,12}$/.test(String(id))) throw new Error('not a filter number');
  const out = [];
  let next = null;
  for (let page = 0; page < QUEUE_PAGES; page++) {
    const qs = `jql=${encodeURIComponent(`filter = ${id}`)}&fields=${QUEUE_FIELDS}&maxResults=${QUEUE_PAGE}`
      + (next ? `&nextPageToken=${encodeURIComponent(next)}` : '');
    const data = await jiraGet(cred, `/rest/api/3/search/jql?${qs}`, deps);
    for (const it of Array.isArray(data && data.issues) ? data.issues : []) {
      if (it && typeof it.key === 'string' && /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(it.key)) out.push(shapeQueue(it.key, it.fields));
    }
    if (!data || data.isLast !== false || typeof data.nextPageToken !== 'string') break;
    next = data.nextPageToken;
  }
  return out;
}

/**
 * Check the site + credentials (Settings > Test). GET /rest/api/3/myself.
 * @returns {Promise<{ ok: boolean, name?: string, error?: string }>}
 */
export async function testJira(cred, deps = {}) {
  try {
    const me = await jiraGet(cred, '/rest/api/3/myself', deps);
    return { ok: true, name: (me && me.displayName) || '' };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}
