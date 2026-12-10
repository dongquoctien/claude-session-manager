/**
 * Read-only Jira Cloud client: GET requests to the configured site only.
 * Nothing here can change a ticket. Credentials go in the Authorization
 * header of requests to that one host; redirects are not followed, so they
 * can't be carried anywhere else.
 */

const FIELDS = 'summary,status,issuetype,parent,issuelinks';
const BATCH = 50;

/**
 * @typedef {Object} JiraIssue
 * @property {string} key
 * @property {string} summary
 * @property {string|null} status
 * @property {string|null} statusCategory   new | indeterminate | done
 * @property {string|null} type
 * @property {boolean} subtask
 * @property {{ key: string, summary: string, status: string|null, type: string|null }|null} parent
 * @property {{ key: string, type: string }[]} links   related issues (relates / blocks / clones…)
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
    subtask: !!(f.issuetype && f.issuetype.subtask),
    parent,
    links: links.slice(0, 10),
  };
}

/**
 * One GET to the site. Throws an Error with `.status` on HTTP errors.
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string} pathAndQuery  starts with /rest/api/3/
 */
async function get(cred, pathAndQuery, deps = {}) {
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
  const out = new Map();
  const list = [...new Set(keys)].filter((k) => /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(k));
  for (let i = 0; i < list.length; i += BATCH) {
    const chunk = list.slice(i, i + BATCH);
    const jql = `key in (${chunk.join(',')})`;
    try {
      const data = await get(cred, `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${FIELDS}&maxResults=${BATCH}`, deps);
      for (const it of Array.isArray(data.issues) ? data.issues : []) {
        if (it && it.key) out.set(it.key, shape(it.key, it.fields));
      }
    } catch (err) {
      if (err.status !== 400) throw err;
      for (const key of chunk) {
        try {
          const it = await get(cred, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${FIELDS}`, deps);
          if (it && it.key) out.set(key, shape(it.key, it.fields));
        } catch (e) {
          if (e.status !== 404 && e.status !== 400) throw e;
        }
      }
    }
  }
  return out;
}

/**
 * Check the site + credentials (Settings > Test). GET /rest/api/3/myself.
 * @returns {Promise<{ ok: boolean, name?: string, error?: string }>}
 */
export async function testJira(cred, deps = {}) {
  try {
    const me = await get(cred, '/rest/api/3/myself', deps);
    return { ok: true, name: (me && me.displayName) || '' };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}
