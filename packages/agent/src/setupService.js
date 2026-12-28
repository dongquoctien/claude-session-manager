/**
 * Set up csm (the first-run dialog, ui/public/setup.js) and the setup pack.
 *
 * A setup pack (`.csmpack`, JSON) is what one teammate exports for another:
 * the team's settings (no token, no personal fields: email, GitHub login,
 * name in the staging sheet, plan files, terminal, notifications), the skills
 * csm's commands run (folders of ~/.claude/skills, as base64 files), and —
 * only when ticked at export, unticked by default — the Auto checklist, which
 * the recipient sees as one more preset to choose, never applied by itself.
 *
 * Nothing is installed or saved before the user says so (apply). A skill that
 * is already here with other content is moved to
 * `<config>/csm-skill-backups/<time>/<name>` first — outside `skills`, so
 * Claude Code never loads a backup as a second skill of the same name.
 * csm never installs software (Claude Code, gh, Git): it shows the commands.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  configDir, normalizeSettings, writeSettings, hasJiraToken, findWindowsTerminal, claudeStatus, updateState, readState,
  AUTO_IDS, presetOf, AUTO_MIN_VERSION, PRESET_NAMES,
} from '@csm/core';
import { folderTrusted } from './autoService.js';

export const PACK_MAX = 8 * 1024 * 1024;
const MAX_SKILLS = 40;
const MAX_FILES = 300;
const FILE_MAX = 2 * 1024 * 1024;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const REL_RE = /^(?!\/)(?!.*\.\.)(?!.*\/\/)[\w .@+()-]+(?:\/[\w .@+()-]+)*$/;
/**
 * Files that look like they hold a secret are never put in a pack: a pack is
 * passed around, and a skill folder can hold a login state or an .env.
 */
const SECRET_RE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|pfx|p12|crt|cer|kdbx|dat|jks|keystore|ppk|ovpn|har|gpg|sqlite|db)|.*(secret|credential|password|passwd|token|cookie|storage[-_]?state|auth[-_]?state).*|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.htpasswd|\.git-credentials|\.mcp\.json|auth\.json|kubeconfig|application-[^/]*\.(ya?ml|properties))$|(^|\/)(\.auth|\.aws|\.ssh|\.docker|\.kube|\.gnupg)\//i;
export const looksSecret = (rel) => SECRET_RE.test(rel);

/** Settings that are the team's, carried by a pack. */
const SHARED = ['projectKeys', 'keySources', 'taskCommand', 'routines', 'finishedStatuses', 'refreshMinutes', 'refreshOnIdle',
  'githubRepos', 'reviewRemindDays', 'approvalsNeeded', 'skipPrLabels', 'rules', 'jiraFilters', 'skipProjects', 'deploys', 'batch', 'comments'];

export function skillsDir() {
  return path.join(configDir(), 'skills');
}
export function backupsDir() {
  return path.join(configDir(), 'csm-skill-backups');
}

/** Skill names csm's commands start with (`/name …`, a plugin's `plugin:name`). */
export function commandSkills(settings) {
  const cmds = [settings.taskCommand, ...settings.routines.flatMap((r) => r.commands), ...Object.values(settings.rules.commands),
    ...settings.jiraFilters.map((f) => f.command), settings.deploys.remerge, settings.deploys.askQa, settings.batch.post, settings.comments.fix, settings.comments.reply];
  const out = new Set();
  for (const c of cmds) {
    const m = /^\/([\w:.-]+)/.exec(c || '');
    if (m && !m[1].includes(':')) out.add(m[1]);
  }
  return [...out];
}

/** Every file of a folder, relative paths with `/`. */
function filesOf(dir, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === '__pycache__') continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) filesOf(dir, r, out);
    else if (e.isFile()) out.push(r);
    if (out.length > MAX_FILES) break;
  }
  return out;
}

/** The skills here, with what csm's commands use. */
export function listSkills(settings) {
  const used = new Set(commandSkills(settings));
  let names = [];
  try { names = fs.readdirSync(skillsDir(), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name); } catch { return []; }
  return names.filter((n) => NAME_RE.test(n) && fs.existsSync(path.join(skillsDir(), n, 'SKILL.md'))).map((name) => {
    const files = filesOf(path.join(skillsDir(), name));
    let size = 0;
    for (const f of files) { try { size += fs.statSync(path.join(skillsDir(), name, f)).size; } catch { /* gone */ } }
    let auto = false;
    try { auto = /--auto\b/.test(fs.readFileSync(path.join(skillsDir(), name, 'SKILL.md'), 'utf8')); } catch { /* none */ }
    return { name, files: files.length, size, used: used.has(name), auto };
  }).sort((a, b) => Number(b.used) - Number(a.used) || a.name.localeCompare(b.name));
}

/**
 * The pack of this computer.
 * @param {any} settings @param {{ skills?: string[], auto?: boolean }} o
 */
export function buildPack(settings, o, appVersion) {
  const shared = {};
  for (const k of SHARED) shared[k] = settings[k];
  shared.staging = { workbook: settings.staging.workbook, link: settings.staging.link, testers: settings.staging.testers, every: settings.staging.every };
  shared.jiraSite = settings.jiraSite;
  const skills = [];
  const skipped = [];
  let total = 0;
  for (const name of (o.skills || []).filter((n) => NAME_RE.test(n)).slice(0, MAX_SKILLS)) {
    const dir = path.join(skillsDir(), name);
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) continue;
    const files = [];
    for (const rel of filesOf(dir).slice(0, MAX_FILES)) {
      // A name the importing side would refuse (checkPack) is left out, not the whole pack.
      if (!REL_RE.test(rel)) continue;
      if (looksSecret(rel)) { skipped.push(`${name}/${rel}`); continue; }
      const buf = fs.readFileSync(path.join(dir, rel));
      if (buf.length > FILE_MAX) continue;
      total += buf.length;
      files.push({ p: rel, b64: buf.toString('base64') });
    }
    skills.push({ name, files });
  }
  if (total > PACK_MAX * 0.7) throw Object.assign(new Error('Those skills are too big for one pack.'), { code: 'TOO_BIG' });
  return {
    csm: 'pack',
    version: 1,
    app: appVersion || null,
    // Auto inside → a recipient needs a csm that knows it.
    minCsm: o.auto ? '0.11.0' : '0.10.6',
    exportedAt: new Date().toISOString(),
    settings: shared,
    skipped,
    auto: o.auto ? { items: Object.fromEntries(AUTO_IDS.map((id) => [id, !!settings.auto.items[id]])), preset: presetOf(settings.auto.items) } : null,
    skills,
  };
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * A pack, checked. Throws a short message for the page.
 * @param {any} pack
 */
export function checkPack(pack) {
  if (!pack || typeof pack !== 'object' || pack.csm !== 'pack' || pack.version !== 1) throw new Error('Not a csm setup pack.');
  const settings = normalizeSettings(pack.settings && typeof pack.settings === 'object' ? pack.settings : {});
  const skills = [];
  for (const s of Array.isArray(pack.skills) ? pack.skills.slice(0, MAX_SKILLS) : []) {
    if (!s || !NAME_RE.test(s.name) || !Array.isArray(s.files) || s.files.length > MAX_FILES) throw new Error(`Skill “${String(s && s.name).slice(0, 40)}” is not valid.`);
    const files = [];
    for (const f of s.files) {
      if (!f || typeof f.p !== 'string' || !REL_RE.test(f.p) || typeof f.b64 !== 'string') throw new Error(`A file of skill ${s.name} is not valid.`);
      if (looksSecret(f.p)) continue; // never installed from a pack either
      const buf = Buffer.from(f.b64, 'base64');
      if (buf.length > FILE_MAX) throw new Error(`A file of skill ${s.name} is too big.`);
      files.push({ p: f.p, buf });
    }
    if (!files.some((f) => f.p === 'SKILL.md')) throw new Error(`Skill ${s.name} has no SKILL.md.`);
    skills.push({ name: s.name, files });
  }
  let auto = null;
  if (pack.auto && typeof pack.auto === 'object' && pack.auto.items && typeof pack.auto.items === 'object') {
    auto = { items: Object.fromEntries(AUTO_IDS.map((id) => [id, pack.auto.items[id] === true])) };
    auto.preset = presetOf(auto.items);
  }
  return { settings, skills, auto, app: typeof pack.app === 'string' ? pack.app.slice(0, 20) : null, minCsm: typeof pack.minCsm === 'string' ? pack.minCsm.slice(0, 20) : null };
}

/** A skill of the pack against the one here: new | same | diff. */
export function skillState(s) {
  const dir = path.join(skillsDir(), s.name);
  if (!fs.existsSync(dir)) return 'new';
  // A pack never holds secret-looking files: this computer's own ones are not a difference.
  const here = filesOf(dir).filter((f) => !looksSecret(f));
  if (here.length !== s.files.length) return 'diff';
  for (const f of s.files) {
    let b;
    try { b = fs.readFileSync(path.join(dir, f.p)); } catch { return 'diff'; }
    if (sha(b) !== sha(f.buf)) return 'diff';
  }
  return 'same';
}

/** Copy one skill in, moving a different one aside first. */
export async function installSkill(s, stamp) {
  const dir = path.join(skillsDir(), s.name);
  const state = skillState(s);
  if (state === 'same') return { name: s.name, state, backup: null };
  let backup = null;
  if (state === 'diff') {
    backup = path.join(backupsDir(), stamp, s.name);
    for (let n = 2; fs.existsSync(backup); n++) backup = path.join(backupsDir(), stamp, `${s.name}-${n}`);
    await fsp.mkdir(path.dirname(backup), { recursive: true });
    await fsp.rename(dir, backup).catch(async () => {
      await fsp.cp(dir, backup, { recursive: true });
      await fsp.rm(dir, { recursive: true, force: true });
    });
  }
  for (const f of s.files) {
    const to = path.join(dir, ...f.p.split('/'));
    if (!to.startsWith(dir + path.sep)) throw new Error('bad path');
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.writeFile(to, f.buf);
  }
  // This computer's own secret-looking files (an .env, a login state) stay in the skill.
  if (backup) {
    for (const rel of filesOf(backup).filter((f) => looksSecret(f))) {
      const to = path.join(dir, ...rel.split('/'));
      if (fs.existsSync(to)) continue;
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.copyFile(path.join(backup, ...rel.split('/')), to);
    }
  }
  return { name: s.name, state, backup };
}

/**
 * Settings after a pack: the team's parts from the pack, the rest kept.
 * The Jira site moves only while no token is stored (a token is only ever
 * sent to the site it was saved for).
 */
export function mergePack(current, packSettings, tokenStored) {
  const out = JSON.parse(JSON.stringify(current));
  for (const k of SHARED) out[k] = packSettings[k];
  out.staging = { ...current.staging, workbook: packSettings.staging.workbook, link: packSettings.staging.link, testers: packSettings.staging.testers, every: packSettings.staging.every };
  if (!tokenStored) out.jiraSite = packSettings.jiraSite;
  return out;
}

function quick(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return r.status === 0 ? String(r.stdout).trim() : null;
  } catch { return null; }
}

/**
 * @param {{ readSettings: () => any, taskService: any, getSessions: () => Promise<any[]>, appVersion?: string, claudeStatus?: Function }} deps
 */
export function createSetupService(deps) {
  /** What the dialog shows: this computer, each part of the settings, Auto's checks. */
  async function check() {
    const s = deps.readSettings();
    const cs = await (deps.claudeStatus || claudeStatus)({ fresh: true });
    const git = quick('git', ['--version']);
    const gh = deps.taskService.githubStatus ? await deps.taskService.githubStatus().catch(() => null) : null;
    const node = quick(process.platform === 'win32' ? 'where.exe' : 'which', ['node']);
    const all = await deps.getSessions();
    const folder = deps.taskService.startFolder ? deps.taskService.startFolder(s, null, all) : null;
    const skills = listSkills(s);
    const autoSkills = [s.taskCommand, s.comments.fix, s.rules.commands.feedback]
      .map((c) => (/^\/([\w.-]+)/.exec(c || '') || [])[1]).filter(Boolean)
      .filter((name, i, a) => a.indexOf(name) === i) // one skill can run two steps
      .map((name) => ({ name, here: skills.some((k) => k.name === name), auto: skills.some((k) => k.name === name && k.auto) }));
    const st = readState();
    return {
      computer: {
        claude: { state: cs.state, version: cs.version, onPath: cs.onPath, shim: cs.shim, plan: cs.plan, auto: cs.features.auto, min: AUTO_MIN_VERSION },
        wt: process.platform !== 'win32' ? null : !!findWindowsTerminal(),
        git: git ? (/(\d+\.\d+(\.\d+)?)/.exec(git) || [])[1] || git : null,
        gh: gh ? { installed: !!gh.installed, signedIn: !!gh.signedIn, login: gh.login || null } : null,
        node: !!node,
      },
      parts: {
        jira: { done: !!(s.jiraSite && s.jiraEmail && hasJiraToken() && s.projectKeys.length), site: s.jiraSite || null, keys: s.projectKeys },
        github: { done: s.githubRepos.length > 0, repos: s.githubRepos.length },
        commands: { done: !!s.taskCommand, task: !!s.taskCommand },
        comments: { done: !!s.jiraSite && s.comments.on && !!(s.comments.fix || s.comments.reply), on: s.comments.on, qa: s.comments.people.filter((p) => p.role === 'qa').length },
        staging: { done: !!(s.staging.workbook && s.staging.name), on: !!s.staging.workbook },
        deploys: { done: s.deploys.envs.length > 0, envs: s.deploys.envs.map((e) => e.name) },
        terminal: { done: true, colors: s.terminalColors, tabs: s.terminalTabs },
        today: { done: s.plan.files.length > 0, files: s.plan.files.length },
      },
      auto: {
        preset: presetOf(s.auto.items),
        presetName: PRESET_NAMES[presetOf(s.auto.items)],
        folder,
        trusted: folder ? folderTrusted(folder) : null,
        skills: autoSkills,
        node: !!node,
        ready: cs.features.auto && !!node && !!s.taskCommand,
      },
      skills,
      done: !!st.setupDone,
    };
  }

  /** @param {any} req @param {any} res @param {URL} url @param {{ send: Function, readJson: Function }} h */
  async function handle(req, res, url, h) {
    const { send, readJson } = h;
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/setup/check') return send(res, 200, await check());
    if (req.method === 'GET' && p === '/api/setup/skills') {
      const s = deps.readSettings();
      return send(res, 200, { skills: listSkills(s), auto: { preset: presetOf(s.auto.items), presetName: PRESET_NAMES[presetOf(s.auto.items)] } });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const body = (await readJson(req, PACK_MAX + 1024)) || {};
    if (p === '/api/setup/export') {
      // A pack of this computer: settings always (team parts only), the
      // skills ticked, the Auto checklist only when ticked.
      try {
        const pack = buildPack(deps.readSettings(), { skills: Array.isArray(body.skills) ? body.skills.map(String) : [], auto: body.auto === true }, deps.appVersion);
        return send(res, 200, { pack });
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (p === '/api/setup/preview' || p === '/api/setup/apply') {
      let pk;
      try { pk = checkPack(body.pack); } catch (e) { return send(res, 400, { error: e.message }); }
      if (p === '/api/setup/preview') {
        const cur = deps.readSettings();
        return send(res, 200, {
          app: pk.app,
          minCsm: pk.minCsm,
          settings: {
            site: pk.settings.jiraSite || null,
            siteKept: !!(hasJiraToken() && pk.settings.jiraSite && pk.settings.jiraSite !== cur.jiraSite),
            keys: pk.settings.projectKeys,
            repos: pk.settings.githubRepos.length,
            routines: pk.settings.routines.length,
            filters: pk.settings.jiraFilters.length,
            envs: pk.settings.deploys.envs.map((e) => e.name),
            staging: !!pk.settings.staging.workbook,
            people: pk.settings.comments.people.length,
            commands: commandSkills(pk.settings),
          },
          skills: pk.skills.map((s) => ({ name: s.name, files: s.files.length, size: s.files.reduce((n, f) => n + f.buf.length, 0), state: skillState(s), auto: /--auto\b/.test((s.files.find((f) => f.p === 'SKILL.md') || { buf: Buffer.alloc(0) }).buf.toString('utf8')) })),
          auto: pk.auto ? { ...pk.auto, presetName: PRESET_NAMES[pk.auto.preset] } : null,
        });
      }
      // apply: the settings (when asked) and the skills ticked.
      const want = new Set(Array.isArray(body.skills) ? body.skills.map(String) : []);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const installed = [];
      const done = new Set();
      for (const s of pk.skills.filter((x) => want.has(x.name))) {
        if (done.has(s.name)) continue; // a pack naming a skill twice installs it once
        done.add(s.name);
        installed.push(await installSkill(s, stamp));
      }
      let saved = null;
      // The pack's Auto checklist only when the user ticked "use it" (unticked at first).
      const useAuto = body.autoItems === true && pk.auto;
      if (body.settings === true || useAuto) {
        const cur = deps.readSettings();
        const next = body.settings === true ? mergePack(cur, pk.settings, hasJiraToken()) : JSON.parse(JSON.stringify(cur));
        if (useAuto) next.auto = { ...next.auto, items: pk.auto.items };
        saved = await writeSettings(next);
      }
      if (deps.taskService.reset) deps.taskService.reset();
      return send(res, 200, { ok: true, installed, settings: saved, backups: installed.some((i) => i.backup) ? path.join(backupsDir(), stamp) : null });
    }
    if (p === '/api/setup/done') {
      await updateState((st) => { st.setupDone = body.done === false ? null : new Date().toISOString(); });
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }

  return { check, handle };
}
