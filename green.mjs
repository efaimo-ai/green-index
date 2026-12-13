#!/usr/bin/env node
// Green Index daily archive. Ported from the 2026-12-07 pilot (efaimo workspace,
// records/research-2026-12-07-green-index/index.mjs): same six agents, same attribution, same rules for "ran".
// Question: when an agent's merged PR adds or changes test files, do those paths appear in the CI logs of the PR's
// head commit? Read-only toward every other repository: each GitHub call is `gh api -X GET`; nothing is cloned or run.
//
//   node green.mjs [--day YYYY-MM-DD] [--cache-dir <dir>]   archive one UTC day to data/YYYY/MM/DD/; without --day:
//        yesterday, then the oldest missing day of the last 14, then fail if an older day is missing
//        [--max-per-hour N] [--search-gap-ms N] [--minutes N] pacing for a shared token; a deadline for the sampling
//   node green.mjs --recompute [YYYY | YYYY-MM | YYYY-MM-DD]   recompute every stored class from the stored log lines
//   node green.mjs --control YYYY-MM --cache-dir <dir>         the month's control sample to control/YYYY/MM/: one PR a
//        [--limit N] [--accept-unanswered]                     person's account opened in each repository the month measured
//   node green.mjs --self-test                                 offline rule cases, then --recompute over the archive
//
// Needs Node 20+ and an authenticated `gh` (GH_TOKEN in Actions): GitHub serves job logs only to an authenticated caller.
// GitHub deletes Actions logs after 90 days by default, so the day's files keep, per sampled PR, every log line the
// classification read (lines.jsonl.gz), and --recompute proves the class follows from those lines alone.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data');
const SEED = 20261207;   // the pilot's seed; mixed with the agent and the day
const PER_AGENT = 5;     // kept PRs per agent per day: see README "Sample size"
const MAX_EXAMINE = 60;  // candidates examined per agent per day at most (another agent's PR does not count)
const POOL = 120;        // candidate repositories drawn per agent before shuffling
const MAX_PAGES = 12;    // search result pages read per query at most
const MAX_LOGS = 40;     // job logs read per PR at most
const AGENTS = [
  { id: 'copilot', queries: ['author:app/copilot-swe-agent'], is: (it) => it.user?.login === 'Copilot' },
  { id: 'devin', queries: ['author:app/devin-ai-integration'], is: (it) => it.user?.login === 'devin-ai-integration[bot]' },
  { id: 'jules', queries: ['author:app/google-labs-jules'], is: (it) => it.user?.login === 'google-labs-jules[bot]' },
  { id: 'cursor', queries: ['author:app/cursor', '"cursor.com/background-agent" in:body'],
    is: (it) => it.user?.login === 'cursor[bot]' || /cursor\.com\/background-agent/.test(it.body || '') },
  { id: 'codex', queries: ['label:codex', '"https://chatgpt.com/codex/tasks" in:body'],
    is: (it) => it.app === 'chatgpt-codex-connector' || /chatgpt\.com\/codex\/tasks\//.test(it.body || '') },
  { id: 'claude-code', queries: ['"Generated with Claude Code" in:body'], is: (it) => (it.body || '').includes('Generated with [Claude Code]') },
];
// Who made a PR is decided from its author or the app that opened it first. A body marker counts only for an agent
// with no bot identity (Claude Code the CLI opens PRs as the person), so a PR that merely mentions an agent's link
// is not that agent's (an earlier rule counted three PRs that only described Codex task links).
const BOT = { Copilot: 'copilot', 'devin-ai-integration[bot]': 'devin', 'google-labs-jules[bot]': 'jules', 'cursor[bot]': 'cursor', 'claude[bot]': 'claude-code' };
const APP = { 'copilot-swe-agent': 'copilot', 'devin-ai-integration': 'devin', 'google-labs-jules': 'jules', cursor: 'cursor', 'chatgpt-codex-connector': 'codex', claude: 'claude-code' };
// The CLI's footer is a line of its own with the link; a phrase quoted in prose is not. Not "the last line": review
// bots (CodeRabbit, cubic, Cursor) append summaries after it (3 of 132 candidates), and 1 of 132 had no emoji.
const CLAUDE_FOOTER = (body) => /^\s*(🤖\s*)?Generated with \[Claude Code\]\(https:\/\/claude\.(ai|com)\/[\w-]*code\)\s*$/m.test(body || '');
const identify = ({ login, app, body }) => BOT[login] || APP[app] || (CLAUDE_FOOTER(body) ? 'claude-code' : null);
// Outside checks count as CI only from apps that run builds and tests; a secret scanner or preview bot is not CI.
const outsideChecks = (checks) => ({
  external: checks.filter((k) => TEST_CI_APP.test(k.app || '')),
  otherChecks: [...new Set(checks.filter((k) => k.app !== 'github-actions' && !TEST_CI_APP.test(k.app || '')).map((k) => k.app))],
});
const TEST_CI_APP = /^(circleci|circleci-checks|travis-ci|buildkite|jenkins|azure-pipelines|appveyor|semaphoreci|drone|cirrus-ci|gitlab|teamcity|bitrise|codemagic|codefresh|google-cloud-build|aws-codebuild|bitbucket-pipelines)$/;

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };

// ---------- default naming rules of each runner ----------
const VITEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;                       // vitest include default
const JEST_FILE = /(\.(test|spec)\.[jt]sx?$)|((^|\/)__tests__\/.+\.[jt]sx?$)/; // jest testMatch default
const PYTEST_FILE = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/;                  // pytest python_files default
// A workspace runner puts the package and task in front of each line it relays (2026-11 re-reading): pnpm -r
// `packages/oauth test: PASS src/a.test.ts`, turbo `@acme/web:test: PASS a.test.ts`, lerna `@acme/core: Test Suites: 3`,
// and a reporter can wrap a file in a log group (`##[group]PASS src/a.test.ts`). jest's lines are matched behind it.
const TASK = String.raw`(?:##\[group\]|[\w@./-]+(?::[\w.-]+)?:\s+|[\w@./-]+ [\w.:-]+:\s+)?`;
const INVOKED = {
  vitest: [/(^|\s)RUN\s+v\d+\.\d+\.\d+/m, /Test Files\s+\d+\s+(passed|failed)/],
  jest: [new RegExp(String.raw`^\s*${TASK}Test Suites:\s+\d+`, 'm'), new RegExp(String.raw`^\s*${TASK}(PASS|FAIL)\s+\S+\.(test|spec)\.[jt]sx?`, 'm')],
  // `pytest -q` drops the session header but keeps the summary line ("532 passed in 23.55s")
  pytest: [/=+ test session starts =+/, /^[=\s]*\d+ (passed|failed|errors?)\b[^\n]* in [\d.]+s\b/m, /^[=\s]*no tests ran in [\d.]+s/m],
  // a changed file that ran under Playwright or unittest in another job did run
  playwright: [/Running \d+ tests? using \d+ workers?/],
  unittest: [/^Ran \d+ tests? in [\d.]+s/m],
  // from 2026-12-13 (the 2026-11 audit): Node's own runner, whose summary ends `# duration_ms 12.3` (TAP) or
  // `ℹ duration_ms 12.3` (spec), and Cypress, which names each spec it ran (`Spec Ran:  a.cy.ts`)
  node: [/^\s*[#ℹ] duration_ms [\d.]+\s*$/m],
  cypress: [/^\s*\(Run Starting\)\s*$/m],
};
const PY_RUNNERS = ['pytest', 'unittest'];
const UNITTEST_LINE = / \.\.\. (ok|FAIL|ERROR|skipped|expected failure|unexpected success)\b|^(FAIL|ERROR): /;
const RESULT_LINE = /(✓|✘|✗|×|❯|↓|√|›|\bPASS\b|\bFAIL\b|::|PASSED|FAILED|ERROR|SKIPPED|\[\s*\d+%\]|\(\d+ tests?\)| \.\.\. (ok|skipped|expected failure)|Spec Ran:\s)/;

// ---------- seeded random ----------
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const strSeed = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, SEED);
function shuffle(arr, rnd) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }

// ---------- gh api with cache, pacing and back-off ----------
const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_PER_HOUR = Number(arg('--max-per-hour', 0));     // 0: no pacing beyond the rate-limit watch
const SEARCH_GAP = Number(arg('--search-gap-ms', 2200));   // the search API allows 30 a minute
let CACHE = null; const calls = { core: 0, search: 0 }; let lastSearch = 0, lastCore = 0;
// The control run takes hours on a shared token: it waits out a rate limit or an outage however long, asks again later
// for what a server error left unanswered instead of caching it, and counts those calls.
let PATIENT = false, unanswered = 0;
let searchLock = Promise.resolve(), coreLock = Promise.resolve();
const key = (s) => crypto.createHash('sha1').update(s).digest('hex');

async function pace(url) {
  const isSearch = url.startsWith('search/');
  const gap = isSearch ? SEARCH_GAP : MAX_PER_HOUR ? 3600e3 / MAX_PER_HOUR : 0;
  if (!gap) return;
  const mine = (isSearch ? searchLock : coreLock).then(async () => {
    const w = (isSearch ? lastSearch : lastCore) + gap - Date.now(); if (w > 0) await sleep(w);
    if (isSearch) lastSearch = Date.now(); else lastCore = Date.now();
  });
  if (isSearch) searchLock = mine; else coreLock = mine;
  await mine;
}
async function ghRaw(url, extra = []) {
  for (let attempt = 0; ; attempt++) {
    await pace(url);
    const kind = url.startsWith('search/') ? 'search' : 'core';
    calls[kind]++;
    if (kind === 'core' && calls.core % 150 === 0) await watchRate();
    try {
      const { stdout } = await run('gh', ['api', '-X', 'GET', ...extra, url], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, windowsHide: true });
      return { status: 200, body: stdout };
    } catch (e) {
      const err = String(e.stderr || e.message);
      const m = err.match(/HTTP (\d{3})/); const status = m ? +m[1] : 0;
      if ((status === 403 && /rate limit/i.test(err)) || status === 429) {
        if (PATIENT) { await waitLimit(kind); attempt--; continue; }
        await sleep(60_000 * (attempt + 1)); if (attempt < 6) continue;
      }
      if ((status >= 500 || status === 0) && attempt < (PATIENT ? 8 : 3)) { await sleep(PATIENT ? 15_000 : 5_000); continue; }
      // no HTTP answer and rate_limit silent too: this machine is offline, which is not an answer about the URL
      if (PATIENT && status === 0 && !(await limits())) { log('no answer from GitHub at all: waiting 60s'); await sleep(60_000); attempt = -1; continue; }
      if (status === 0 || status >= 500) unanswered++;
      return { status: status || -1, body: null };
    }
  }
}
const limits = () => run('gh', ['api', '-X', 'GET', 'rate_limit'], { windowsHide: true }).then((r) => JSON.parse(r.stdout).resources, () => null);
const coreLeft = () => limits().then((r) => r && r.core);
// A primary limit says when it reopens; a secondary one does not, so that one is tried again after a minute.
async function waitLimit(kind) {
  const lim = (await limits())?.[kind];
  const wait = lim && !lim.remaining ? lim.reset * 1000 - Date.now() + 5000 : 60_000;
  log(`rate limit (${kind}): waiting ${Math.round(wait / 1000)}s`);
  await sleep(Math.max(wait, 5000));
}
async function watchRate() {
  const core = await coreLeft();
  if (!core) return;
  if (core.remaining < 200) { const wait = core.reset * 1000 - Date.now() + 5000; log(`rate: ${core.remaining} left, waiting ${Math.round(wait / 1000)}s`); await sleep(Math.max(wait, 0)); }
}
// JSON GET; `keep` trims what is cached (large trees).
async function api(url, keep = (x) => x) {
  const f = path.join(CACHE, 'api', key(url) + '.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const r = await ghRaw(url);
  const out = { status: r.status, body: r.body ? keep(JSON.parse(r.body.toString('utf8'))) : null };
  if (!(PATIENT && (r.status <= 0 || r.status >= 500))) fs.writeFileSync(f, JSON.stringify(out));
  return out;
}
// Job log as text; cached gzipped. Returns { status, text }.
async function jobLog(o, r, id) {
  const base = path.join(CACHE, 'logs', `${o}__${r}__${id}`);
  if (fs.existsSync(base + '.gz')) return { status: 200, text: zlib.gunzipSync(fs.readFileSync(base + '.gz')).toString('utf8') };
  if (fs.existsSync(base + '.status')) return { status: +fs.readFileSync(base + '.status', 'utf8'), text: null };
  // logs carry ANSI colour codes; gh refuses to print them without this flag (they only go to a buffer here)
  const res = await ghRaw(`repos/${o}/${r}/actions/jobs/${id}/logs`, ['--allow-escape-sequences']);
  if (res.status !== 200) { if (res.status > 0 && !(PATIENT && res.status >= 500)) fs.writeFileSync(base + '.status', String(res.status)); return { status: res.status, text: null }; }
  fs.writeFileSync(base + '.gz', zlib.gzipSync(res.body));
  return { status: 200, text: res.body.toString('utf8') };
}
let LOGFILE = null; // the control run also appends its progress here, for whoever looks in on a detached process
const log = (...m) => { const t = new Date().toISOString(); console.error(t.slice(11, 19), ...m); if (LOGFILE) fs.appendFileSync(LOGFILE, `${t.slice(0, 19)}Z ${m.join(' ')}\n`); };

// ---------- sampling frame: one UTC day ----------
let DAY = null, WINDOW = null;
const searchUrl = (q, page, per = 100) => `search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=${per}&page=${page}`;
const slim = (j) => ({ total_count: j.total_count, items: (j.items || []).map((it) => ({ number: it.number, repository_url: it.repository_url, user: { login: it.user?.login }, app: it.performed_via_github_app?.slug, body: it.body || '', merged_at: it.pull_request?.merged_at, html_url: it.html_url })) });
async function search(q, page, per) {
  const res = await api(searchUrl(q, page, per), slim);
  if (res.status !== 200) throw new Error(`search http ${res.status}: ${q}`); // a failed search would look like a quiet day
  return res.body;
}
let searchFn = search; // the self-test swaps in a fake
// Slots split the day so each holds about 800 results (the search API returns 1,000 at most per query). Their length
// divides 24, so the slots cover the whole day.
const slotHoursFor = (total) => [24, 12, 8, 6, 4, 3, 2, 1].find((h) => h <= Math.floor((24 * 800) / Math.max(total, 1))) || 1;

async function drawPool(agent) {
  const rnd = mulberry32(strSeed(`${agent.id}:${DAY}`));
  const byRepo = new Map(); const frame = []; const totals = {};
  for (const [qi, q] of agent.queries.entries()) {
    const sq0 = `is:pr is:merged is:public merged:${WINDOW[0]}..${WINDOW[1]} ${q}`;
    const total = (await searchFn(sq0, 1, 1)).total_count || 0;
    totals[q] = total;
    if (!total) continue;
    const slotHours = slotHoursFor(total);
    const order = shuffle([...Array(24 / slotHours).keys()], rnd);
    const full = () => byRepo.size >= POOL * ((qi + 1) / agent.queries.length);
    let read = 0;
    for (const s of order) {
      if (full() || read >= MAX_PAGES) break;
      const from = new Date(Date.parse(WINDOW[0]) + s * slotHours * 3600e3);
      const to = new Date(from.getTime() + slotHours * 3600e3 - 1000);
      const sq = `is:pr is:merged is:public merged:${from.toISOString().slice(0, 19)}Z..${to.toISOString().slice(0, 19)}Z ${q}`;
      const p1 = await searchFn(sq, 1); read++;
      // The pilot read one random page per slot. A quiet day is one slot, and a short last page left the pool with a
      // handful of repositories (2026-11-01: Codex 2 of the 18 its app's 53 PRs came from), so the slot's pages are
      // read in seeded order until the pool is full. Page 1 is already here for the count and is used when its turn comes.
      const pages = shuffle([...Array(Math.min(10, Math.ceil(p1.total_count / 100))).keys()].map((i) => i + 1), rnd);
      for (const pick of pages) {
        if (full() || (pick !== 1 && read >= MAX_PAGES)) break;
        const pg = pick === 1 ? p1 : (read++, await searchFn(sq, pick));
        frame.push({ query: q, slot: `${from.toISOString()}/${slotHours}h`, total: p1.total_count, page: pick, items: pg.items.length });
        for (const it of pg.items) {
          if (!agent.is(it)) continue;
          if (!(it.merged_at >= WINDOW[0] && it.merged_at <= WINDOW[1])) continue;
          const repo = it.repository_url.split('/').slice(-2).join('/');
          if (!byRepo.has(repo)) byRepo.set(repo, { repo, number: it.number, login: it.user?.login });
        }
      }
    }
  }
  const pool = [...byRepo.values()].sort((a, b) => (a.repo + a.number).localeCompare(b.repo + b.number));
  return { pool: shuffle(pool, rnd), frame, totals };
}

// ---------- runner at the PR base ----------
const CFG = /(^|\/)(package\.json|pyproject\.toml|setup\.cfg|pytest\.ini|tox\.ini|(vitest|jest)\.(config|workspace)\.[cm]?[jt]s|vitest\.workspace\.json)$/;
async function fileText(o, r, p, ref) {
  const res = await api(`repos/${o}/${r}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, (j) => ({ content: j.content || '', size: j.size }));
  return res.status === 200 ? Buffer.from(res.body.content, 'base64').toString('utf8') : null;
}
function ancestors(p) { const parts = p.split('/'); const out = []; for (let i = parts.length - 1; i >= 0; i--) out.push(parts.slice(0, i).join('/')); return out; } // deepest first, '' = root
const inDir = (d, name) => (d ? `${d}/${name}` : name);

async function jsRunner(o, r, ref, cfgs, file) {
  for (const d of ancestors(file)) {
    const names = cfgs.filter((c) => path.posix.dirname(c) === (d || '.'));
    const has = (re) => names.some((n) => re.test(path.posix.basename(n)));
    let v = has(/^vitest\./), j = has(/^jest\./), testScript = '';
    if (names.includes(inDir(d, 'package.json'))) {
      const t = await fileText(o, r, inDir(d, 'package.json'), ref);
      try {
        const pj = JSON.parse(t); const deps = { ...pj.dependencies, ...pj.devDependencies };
        const scripts = Object.values(pj.scripts || {}).join(' ');
        testScript = String(pj.scripts?.test || '');
        v ||= 'vitest' in deps || /\bvitest\b/.test(scripts);
        j ||= 'jest' in deps || /\bjest\b/.test(scripts) || 'jest' in pj;
      } catch { /* unreadable package.json: keep looking upward */ }
    }
    if (v && j) return /\bjest\b/.test(testScript) && !/\bvitest\b/.test(testScript) ? { runner: 'jest', at: d || '.' } : { runner: 'vitest', at: d || '.' };
    if (v) return { runner: 'vitest', at: d || '.' };
    if (j) return { runner: 'jest', at: d || '.' };
  }
  return null;
}
async function pyRunner(o, r, ref, cfgs, file) {
  let read = 0;
  for (const d of ancestors(file)) {
    for (const [name, re] of [['pytest.ini', null], ['pyproject.toml', /pytest/], ['setup.cfg', /\[tool:pytest\]/], ['tox.ini', /\[pytest\]/]]) {
      if (!cfgs.includes(inDir(d, name))) continue;
      if (!re) return { runner: 'pytest', at: d || '.' };
      if (read++ >= 4) return null;
      const t = await fileText(o, r, inDir(d, name), ref);
      if (t && re.test(t)) return { runner: 'pytest', at: d || '.' };
    }
  }
  return null;
}

// ---------- log matching ----------
// `used`, when given, collects the numbers of the lines a decision read; those lines are what the archive keeps.
function cleanLog(t) {
  return t.replace(/^﻿/, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\\/g, '/');
}
function variants(p) {
  const parts = p.split('/'); const v = [];
  for (let i = 0; i < parts.length - 1; i++) v.push({ s: parts.slice(i).join('/'), tier: i === 0 ? 'full' : 'suffix' });
  v.push({ s: parts.at(-1), tier: parts.length === 1 ? 'full' : 'base' }); // a file at the repo root: its name is its full path
  // unittest -v names a test by its dotted module (`test_y (tests.test_x.T.test_y) ... ok`); same tiers, unittest lines only
  if (p.endsWith('.py')) for (const x of [...v]) v.push({ s: x.s.slice(0, -3).replace(/\//g, '.'), tier: x.tier, dotted: true });
  return v;
}
// A result line that reports the file's tests as skipped only. Skipped tests did not run.
const PROGRESS_ROW = /^\s*[.sFExX]+\s*(\[\s*\d+%\])?\s*$/;
function skipOnly(line, s, lines = [], i = -1) {
  const rest = line.slice(line.indexOf(s) + s.length);
  if (/↓/.test(line) || /\((\d+) tests? \| \1 skipped\)/.test(line)) return true;           // vitest
  // pytest progress, all `s`, unless the file's row wraps onto following rows that hold another outcome
  if (/^\s+s+\s*(\[\s*\d+%\])?\s*$/.test(rest)) {
    for (let k = i + 1; k > 0 && k < lines.length && PROGRESS_ROW.test(lines[k]); k++) if (/[.FExX]/.test(lines[k].replace(/\[\s*\d+%\]/, ''))) return false;
    return true;
  }
  if (/\bSKIPPED\b/.test(line) && !/\b(PASSED|FAILED|ERROR|XFAIL|XPASS)\b/.test(line)) return true; // pytest -v
  if (/ \.\.\. skipped\b/.test(line)) return true;                                             // unittest -v
  return /^\s*-\s+\d+\s/.test(line);                                                           // playwright list
}
function hit(line, s) {
  for (let i = line.indexOf(s); i >= 0; i = line.indexOf(s, i + 1)) {
    const before = i ? line[i - 1] : ' '; const after = line[i + s.length] || ' ';
    if (!/[A-Za-z0-9_.-]/.test(before) && !/[A-Za-z0-9_]/.test(after)) return true;
  }
  return false;
}
// A line that shows the file executed without being a runner result line: a coverage row for the test file,
// a stack frame inside it, a task runner saying it is executing it. Anything else (a build copying the file,
// a changed-files list) is kind `other` and does not count.
const EXEC_LINE = /\b\d+(\.\d+)?%\s*$|\bat .*:\d+:\d+\)?\s*$|File ".*", line \d+|\bexecuting\b/;
// pytest --durations rows (`1.95s call  tests/x.py::t`) time a phase, a test skipped inside its body included: not a result.
const DURATION_LINE = /^\s*[\d.]+s (call|setup|teardown)\s/;
const DASHES = new RegExp(`[${String.fromCodePoint(0x2013, 0x2014)}]`, 'g');
// A bare pytest node id on its own line heads a warnings-summary entry; a skipped test can raise a warning too.
const NODEID_ONLY = /^\s*\S+\.py::\S+\s*$/;
// A shell or Node glob as a regex over a whole path: `**/` any directories, `*` and `?` inside one, `{a,b}` either.
const globRe = (g) => new RegExp(`^${g.replace(/^\.\//, '').replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*\*\/|\*\*|\*|\?|\{([^}]*)\}/g, (x, alt) => (x === '**/' ? '(?:.*/)?' : x === '**' ? '.*' : x === '*' ? '[^/]*' : x === '?' ? '[^/]' : `(?:${alt.split(',').join('|')})`))}$`);
// Some runners print a test file relative to a root they state, so a file directly in that root shows only its bare
// name (2026-11 audit): vitest states its root (` RUN  v5.0.5 /w/repo/repo/actions/js`), Cypress the pattern it searched
// (`Searched:  cypress/e2e/**/*.ts`), `unittest discover` its start directory (`-s tests`, or `-t` when given) on the
// command line. The nearest such line before the result line decides; its index, or -1 when it does not place the file.
const VITEST_ROOT = /^\s*RUN\s+v\d+\.\d+\.\d+\s+(\S+)/;
const CYPRESS_SEARCHED = /Searched:\s+(\S+)/;
const DISCOVER = /\bunittest\s+discover\b(.*)/;
function discoverTop(argText) {
  const tok = argText.trim().split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')); const pos = []; let s = null, t = null;
  for (let k = 0; k < tok.length; k++) {
    if (/^(-s|--start-directory)$/.test(tok[k])) s = tok[++k]; else if (/^(-t|--top-level-directory)$/.test(tok[k])) t = tok[++k];
    else if (/^(-p|--pattern|-k)$/.test(tok[k])) k++; else if (/^(\d?[<>]|[;&|])/.test(tok[k])) break; else if (!tok[k].startsWith('-')) pos.push(tok[k]);
  }
  return (t ?? pos[2] ?? s ?? pos[0] ?? '').replace(/^\.\/?|\/$/g, '');
}
function rooted(lines, i, p, dotted) {
  const line = lines[i]; const dir = path.posix.dirname(p);
  const [re, places] = dotted ? [DISCOVER, (m) => { const top = discoverTop(m[1]); return !!top && `/${p}`.endsWith(`/${top}/${path.posix.basename(p)}`); }]
    : /Spec Ran:\s/.test(line) ? [CYPRESS_SEARCHED, (m) => variants(p).some((v) => !v.dotted && v.tier !== 'base' && globRe(m[1]).test(v.s))]
      : /^\s*(✓|×|❯|↓)\s/.test(line) ? [VITEST_ROOT, (m) => m[1].endsWith(`/${dir}`)] : [];
  if (!re) return -1;
  for (let k = i - 1; k >= 0; k--) { const m = lines[k].length <= 2000 && lines[k].match(re); if (m) return places(m) ? k : -1; }
  return -1;
}
// `node --test <files or globs>`: Node's reporters print test names, not files, so the command line says which files a
// run took (2026-11 audit: five changed .mjs and .cjs files ran this way and were judged not run). A summary
// (`# tests 21` before `# duration_ms`) belongs to the nearest call line above it. A call that names no file (Node's
// default patterns) or a directory does not say which files ran.
const NODE_TESTS = /^\s*[#ℹ] tests (\d+)\s*$/;
const NODE_VALUE_FLAG = /^(--(import|require|loader|experimental-loader|test-reporter|test-reporter-destination|test-name-pattern|test-skip-pattern|test-concurrency|test-timeout|test-shard|test-coverage-include|test-coverage-exclude|env-file|conditions|input-type)|-[rC])$/;
function nodeCall(line) {
  if (line.length > 2000 || !/\bnode(\.exe)?\s.*--test(\s|$)/.test(line)) return null;
  for (const seg of line.split(/&&|\|\||[;|]/)) {
    const tok = seg.trim().split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, ''));
    const at = tok.findIndex((t) => /^(\S*\/)?node(\.exe)?$/.test(t));
    if (at < 0 || !tok.slice(at + 1).includes('--test')) continue;
    const files = [];
    for (let k = at + 1; k < tok.length; k++) {
      if (/^(\d?[<>])/.test(tok[k])) break; // a redirection ends the arguments
      if (NODE_VALUE_FLAG.test(tok[k])) k++; else if (tok[k] && !tok[k].startsWith('-')) files.push(tok[k]);
    }
    return { files, named: files.length > 0 && files.every((f) => /[*?{]|\.[cm]?[jt]sx?$/.test(f)) };
  }
  return null;
}
// The job's node runs, each call line and summary line marked as read: [{ files, named, ran, line }], and whether a run
// with tests came from a call that names no file (or from no call line at all).
function nodeRuns(lines, used) {
  const runs = []; let call = null, unnamed = false;
  for (const [i, l] of lines.entries()) {
    const c = nodeCall(l);
    if (c) { call = { ...c, ran: false, line: l.trim().slice(0, 160).replace(DASHES, '-') }; runs.push(call); used?.add(i); continue; }
    if (!INVOKED.node[0].test(l)) continue;
    used?.add(i);
    let t = i - 1; while (t >= Math.max(0, i - 8) && !NODE_TESTS.test(lines[t])) t--;
    if (t < Math.max(0, i - 8)) continue;
    used?.add(t);
    if (!+lines[t].match(NODE_TESTS)[1]) continue;
    if (call) call.ran = true;
    if (!call?.named) unnamed = true;
  }
  return { runs, unnamed };
}
function nodeHit(runs, p) {
  for (const v of variants(p).filter((x) => !x.dotted)) for (const r of runs) {
    if (!r.ran) continue;
    if (r.files.some((f) => { const a = f.replace(/^\.\//, ''); return /[*?{]/.test(a) ? globRe(a).test(v.s) : a === v.s || a.endsWith(`/${v.s}`); })) return { tier: v.tier, kind: 'command', line: r.line };
  }
  return null;
}
// Every variant is tried, so a dotted unittest result is not hidden by a build line that named the file first.
// A counted result returns at once; otherwise the strongest find wins: skipped, then execution, then other, then name only.
function findPath(lines, p, used) {
  let best = null, bestScore = 0;
  const keep = (m, score) => { if (score > bestScore) { best = m; bestScore = score; } };
  for (const { s, tier: named, dotted } of variants(p)) {
    for (const [i, line] of lines.entries()) {
      if (line.length > 2000 || !line.includes(s) || !hit(line, s)) continue;
      if (used) { used.add(i); for (let k = i + 1; k < lines.length && PROGRESS_ROW.test(lines[k]); k++) used.add(k); } // skipOnly reads on
      if (dotted && !UNITTEST_LINE.test(line)) continue;
      const r = named === 'base' ? rooted(lines, i, p, dotted) : -1;
      if (r >= 0) used?.add(r);
      const tier = r >= 0 ? 'root' : named; const base = tier === 'base';
      // house style: the evidence line is our text, so no en or em dash; the kept log lines are other people's and stay as they were
      const l = line.trim().slice(0, 160).replace(DASHES, '-');
      if (RESULT_LINE.test(line) && !DURATION_LINE.test(line) && !NODEID_ONLY.test(line)) {
        if (skipOnly(line, s, lines, i)) keep({ tier, kind: 'result', skipped: true, line: l }, base ? 1 : 4);
        else if (base) keep({ tier, kind: 'result', line: l }, 1);
        else return { tier, kind: 'result', line: l };
      } else if (EXEC_LINE.test(line)) keep({ tier, kind: 'exec', line: l }, base ? 1 : 3);
      else keep({ tier, kind: 'other', line: l }, base ? 1 : 2);
    }
  }
  return best;
}
const counts = (m) => m && m.tier !== 'base' && m.kind !== 'other' && !m.skipped;
// Does this log print passing test files by name? Failure summaries alone (`pytest -q` prints only FAILED lines) do not count.
// For pytest we keep the directories it printed: `-q` steps and `-v` steps can share one job.
const PY_LISTED = /[\w./-]*(test_\w*|\w+_test)\.py\b.*(\[\s*\d+%\]|\bPASSED\b)|\bPASSED\b.*(test_\w*|\w+_test)\.py\b/;
const PY_PATH = /([\w./-]*(?:test_\w*|\w+_test)\.py)\b/;
const JS_LISTED = new RegExp(String.raw`(✓|❯|↓|√)\s.*\.(test|spec)\.[cm]?[jt]sx?\b|^\s*${TASK}PASS\s+\S*(\.(test|spec)\.|__tests__\/)|Spec Ran:\s+\S`);
const UNITTEST_OK = /\(([\w.]+)\) \.\.\. ok\b/;
// Playwright names a spec only as `› e2e/a.spec.ts:3:5` (list and line reporters); dot and github print counts alone
const PW_NAMED = /›\s+\S+\.[cm]?[jt]sx?:\d+:\d+/;
const PY_INTERRUPTED = /Interrupted: \d+ errors? during collection/;
const PY_RAN = /\b\d+ (passed|failed)\b.* in [\d.]+s\b/;
// The answer depends only on the first JS line and the first line of each directory, so only those are kept.
function listsFiles(lines, used) {
  const pyDirs = new Set(); let js = false;
  for (const [i, l] of lines.entries()) {
    if (l.length >= 2000) continue;
    const before = pyDirs.size;
    if (PY_LISTED.test(l)) pyDirs.add(path.posix.dirname(l.match(PY_PATH)[1]).replace(/^\.\/?|^\.$/, ''));
    const u = l.match(UNITTEST_OK); // module is the dotted part before the first CamelCase class name
    if (u) { const mod = u[1].split('.'); const k = mod.findIndex((x) => /^[A-Z]/.test(x)); pyDirs.add(mod.slice(0, Math.max(k, 1) - 1).join('/')); }
    if (!js && JS_LISTED.test(l)) { js = true; used?.add(i); }
    if (pyDirs.size > before) used?.add(i);
  }
  return { js, py: pyDirs.size > 0, pyDirs: [...pyDirs] };
}
const sameDir = (a, b) => a === b || (b && a.endsWith('/' + b)) || (a && b.endsWith('/' + a));
const rank = (m) => (counts(m) ? 3 : m?.skipped && m.tier !== 'base' ? 2 : m ? 1 : 0);
// Lines of the first match of a regex, so the same regex matches the kept lines again.
function markMatch(text, re, used) {
  const m = text.match(re); if (!m) return;
  const line = (at) => text.slice(0, at).split('\n').length - 1;
  for (let i = line(m.index); i <= line(m.index + m[0].length); i++) used.add(i);
}

// One job's log against the changed test files, in the order the pilot read it. The live run and --recompute both
// call this, so the kept lines are judged by the same code that judged the whole log.
function readJob(j, lines, tests, match, used) {
  const text = lines.join('\n');
  // any runner counts: a repo whose config says jest can run vitest in CI, and the path is what we look for
  const seen = Object.keys(INVOKED).filter((k) => INVOKED[k].some((re) => re.test(text)));
  if (used) for (const k of seen) markMatch(text, INVOKED[k].find((re) => re.test(text)), used);
  if (!seen.length) return null;
  const lists = listsFiles(lines, used);
  // A node run that names no file can have run any JS file, so the job no longer says which ran; one where node was the
  // only JS runner and named every file says it on its command lines.
  const node = seen.includes('node') ? nodeRuns(lines, used) : { runs: [], unnamed: false };
  if (node.unnamed) lists.js = false;
  else if (node.runs.some((r) => r.ran) && !seen.some((k) => !PY_RUNNERS.includes(k) && k !== 'node')) lists.js = true;
  // Playwright that names no spec can have run any JS file, so the job no longer says which ran (2026-11 none ran rows)
  if (seen.includes('playwright')) { const named = lines.findIndex((l) => l.length < 2000 && PW_NAMED.test(l)); if (named >= 0) used?.add(named); else lists.js = false; }
  // pytest stopped by collection errors (`Interrupted: 2 errors during collection`) ran no test at all: when no pytest
  // summary in the job counts a passed or failed test, and no unittest ran, the job ran no Python file (2026-11 audit)
  const stop = seen.includes('pytest') && !seen.includes('unittest') ? lines.findIndex((l) => l.length < 2000 && PY_INTERRUPTED.test(l)) : -1;
  if (stop >= 0) { used?.add(stop); const ran = lines.findIndex((l) => l.length < 2000 && PY_RAN.test(l)); if (ran >= 0) used?.add(ran); else lists.pyAll = true; }
  const tj = { id: j.id, run: j.run, name: j.name, conclusion: j.conclusion, runners: seen, lists };
  for (const t of tests) {
    if (counts(match[t.path])) continue;
    const f = findPath(lines, t.path, used); const n = nodeHit(node.runs, t.path);
    const m = rank(n) > rank(f) ? n : f;
    if (rank(m) > rank(match[t.path])) match[t.path] = { job: j.id, ...m };
  }
  return tj;
}
// Every job read also keeps its step commands (from 2026-12-07): a "no test job" PR keeps no other line, and a later
// rule (node --test, bun, mocha) could re-judge it from them once GitHub has deleted the log. They come from the log
// the live run read whole, so recompute gives the same answers with them.
const keepSteps = (lines, used) => { for (const [i, l] of lines.entries()) if (l.startsWith('##[group]Run ')) used.add(i); };
// Kept lines back into a log: runs that were not adjacent are split by a line no rule can match or read across.
const GAP = '\u0000';
function rebuild(kept) {
  const out = []; let prev = null;
  for (const [i, t] of kept) { if (prev !== null && i !== prev + 1) out.push(GAP); out.push(t); prev = i; }
  return out;
}

// Per file: ran (path on a result or execution line) | skipped (only skip results: collected, all skipped; not ran) |
// unreadable (a log failed to download, it may have run there) | not run (no job of its language's runners, or every
// such job printed passing files, for Python from the same directory, and not this one) | quiet (otherwise: a job
// ran a runner of its language without printing file names, e.g. `pytest -q`, xdist, a dot reporter).
// PR class: all ran | some ran (one ran, one confirmed not run or skipped) | ran, rest unknown (one ran, the rest quiet
// or unreadable) | none ran | quiet log | logs unavailable | no test job found.
function classify({ tests, match, testJobs, logsFailed, logsTried, eligible, external }) {
  const capped = eligible.length > logsTried; // logs past MAX_LOGS were not read: a file found in none may be in one of them
  const status = Object.fromEntries(tests.map((t) => {
    const m = match[t.path];
    if (counts(m)) return [t.path, 'ran'];
    if (logsFailed) return [t.path, 'unreadable'];
    if (rank(m) === 2) return [t.path, 'skipped'];
    if (capped) return [t.path, 'unreadable'];
    const py = t.runner === 'pytest'; const dir = path.posix.dirname(t.path).replace(/^\.$/, ''); // root, as listsFiles writes it
    const own = testJobs.filter((j) => j.runners.some((x) => PY_RUNNERS.includes(x) === py));
    const listed = (j) => (py ? j.lists.pyAll || j.lists.pyDirs.some((d) => sameDir(dir, d)) : j.lists.js);
    return [t.path, !own.length || own.every(listed) ? 'not run' : 'quiet'];
  }));
  const n = (s) => tests.filter((t) => status[t.path] === s).length;
  let cls;
  if (testJobs.length) {
    if (n('ran') === tests.length) cls = 'all ran';
    else if (n('ran')) cls = n('not run') + n('skipped') ? 'some ran' : 'ran, rest unknown';
    else cls = n('unreadable') ? 'logs unavailable' : n('quiet') ? 'quiet log' : 'none ran';
  } else if (logsFailed || capped) cls = 'logs unavailable'; // a log we could not read, or did not, may have been the test job
  else if (!eligible.length && external.length) cls = 'logs unavailable';
  else cls = 'no test job found';
  return { status, cls };
}
const listsOut = (l) => ({ js: l.js, py: l.py, py_dirs: l.pyDirs.length, ...(l.pyAll && { py_all: true }) });

// ---------- one candidate ----------
async function examine(agent, c) {
  const [o, r] = c.repo.split('/');
  const out = { agent: agent.id, repo: c.repo, pr: c.number };
  let who = BOT[c.login];
  out.identified_by = 'author';
  if (!who) { // a person's login: read the issue for the app that opened it and the body
    const iss = await api(`repos/${o}/${r}/issues/${c.number}`, (j) => ({ login: j.user?.login, app: j.performed_via_github_app?.slug || null, body: j.body || '' }));
    if (iss.status !== 200) return { ...out, reason: `issue http ${iss.status}` };
    who = identify(iss.body);
    out.identified_by = BOT[iss.body.login] ? 'author' : APP[iss.body.app] ? `app ${iss.body.app}` : 'footer';
  }
  if (who !== agent.id) return { ...out, reason: `not this agent (${who || 'none'})` };
  return measure(out, o, r, c.number);
}
// The keep rule and the reading of CI at the head commit. The agent sample and the control sample both come through
// here, so a control PR is kept and classed by the code that keeps and classes an agent's.
async function measure(out, o, r, number) {
  const files = [];
  for (let page = 1; page <= 3; page++) {
    const res = await api(`repos/${o}/${r}/pulls/${number}/files?per_page=100&page=${page}`, (j) => j.map((f) => ({ filename: f.filename, status: f.status, changes: f.changes })));
    if (res.status !== 200) return { ...out, reason: `files http ${res.status}` };
    files.push(...res.body);
    if (res.body.length < 100) break;
  }
  const changed = files.filter((f) => ['added', 'modified', 'changed'].includes(f.status) || (f.status === 'renamed' && f.changes > 0))
    .map((f) => f.filename).filter((f) => !/(^|\/)node_modules\//.test(f));
  const jsC = changed.filter((f) => VITEST_FILE.test(f) || JEST_FILE.test(f));
  const pyC = changed.filter((f) => PYTEST_FILE.test(f));
  if (!jsC.length && !pyC.length) return { ...out, reason: 'no test file in diff' };

  const pr = await api(`repos/${o}/${r}/pulls/${number}`, (j) => ({ base: j.base?.sha, head: j.head?.sha, merged_at: j.merged_at }));
  if (pr.status !== 200) return { ...out, reason: `pull http ${pr.status}` };
  const { base: ref, head, merged_at } = pr.body;
  const tree = await api(`repos/${o}/${r}/git/trees/${ref}?recursive=1`, (j) => ({ truncated: j.truncated, cfgs: (j.tree || []).filter((t) => t.type === 'blob' && CFG.test(t.path)).map((t) => t.path) }));
  if (tree.status !== 200) return { ...out, reason: `tree http ${tree.status}` };
  const cfgs = tree.body.cfgs;

  const tests = [];
  for (const f of jsC) {
    const rn = await jsRunner(o, r, ref, cfgs, f);
    if (rn && (rn.runner === 'vitest' ? VITEST_FILE : JEST_FILE).test(f)) tests.push({ path: f, ...rn });
  }
  for (const f of pyC) { const rn = await pyRunner(o, r, ref, cfgs, f); if (rn) tests.push({ path: f, ...rn }); }
  if (!tests.length) return { ...out, reason: 'no vitest/jest/pytest for the changed test files' };
  const runners = [...new Set(tests.map((t) => t.runner))];

  // CI at the head commit
  const runsRes = await api(`repos/${o}/${r}/actions/runs?head_sha=${head}&per_page=100`, (j) => ({ total: j.total_count, runs: (j.workflow_runs || []).map((w) => ({ id: w.id, name: w.name, event: w.event, status: w.status, conclusion: w.conclusion })) }));
  const checksRes = await api(`repos/${o}/${r}/commits/${head}/check-runs?per_page=100`, (j) => ({ checks: (j.check_runs || []).map((k) => ({ app: k.app?.slug, name: k.name, conclusion: k.conclusion })) }));
  const all = runsRes.body?.runs || [];
  const runs = all.filter((w) => w.event !== 'dynamic'); // `dynamic` is the agent's own session (Copilot), not CI
  const { external, otherChecks } = outsideChecks(checksRes.body?.checks || []);
  const jobs = [];
  for (const w of runs.filter((w) => !['action_required', 'skipped'].includes(w.conclusion))) {
    const jr = await api(`repos/${o}/${r}/actions/runs/${w.id}/jobs?per_page=100`, (j) => (j.jobs || []).map((x) => ({ id: x.id, name: x.name, conclusion: x.conclusion, steps: (x.steps || []).length, run: w.name })));
    jobs.push(...(jr.body || []));
  }
  const prio = (n) => (/test|pytest|jest|vitest|unit|spec/i.test(n) ? 0 : /\bci\b|check|build|verify|python|node/i.test(n) ? 1 : 2);
  const eligible = jobs.filter((x) => ['success', 'failure', 'cancelled', 'timed_out'].includes(x.conclusion)) // steps is often [] in the API even when the job ran
    .sort((a, b) => prio(`${a.run} ${a.name}`) - prio(`${b.run} ${b.name}`) || a.id - b.id);

  const match = {}; const testJobs = []; const read = []; let logsTried = 0, logsFailed = 0;
  for (const j of eligible) {
    if (logsTried >= MAX_LOGS || tests.every((t) => counts(match[t.path]))) break;
    logsTried++;
    const lg = await jobLog(o, r, j.id);
    if (lg.status !== 200) { logsFailed++; read.push({ id: j.id, status: lg.status, lines: [] }); continue; }
    const lines = cleanLog(lg.text).split('\n');
    const used = new Set();
    keepSteps(lines, used);
    const tj = readJob(j, lines, tests, match, used);
    if (tj) testJobs.push(tj);
    read.push({ id: j.id, status: 200, lines: [...used].sort((a, b) => a - b).map((i) => [i, lines[i]]) });
  }
  const { status, cls } = classify({ tests, match, testJobs, logsFailed, logsTried, eligible, external });
  let why = null;
  if (cls === 'no test job found') {
    if (eligible.length) why = 'jobs ran, no runner output';
    else if (runs.length) why = 'runs, but no job ran';
    else {
      const wf = await api(`repos/${o}/${r}/actions/workflows?per_page=1`, (j) => ({ total: j.total_count })); // today's count, not the base's
      why = wf.body?.total ? 'workflows exist, none ran at the head' : 'no workflow in the repo';
    }
  }
  const clean = (s) => String(s ?? '').replace(DASHES, '-'); // job names are free text; the archive keeps the house style
  return {
    ...out, reason: 'kept', merged_at, head, runners,
    test_files: tests.map((t) => ({ path: t.path, runner: t.runner, config_at: t.at })),
    class: cls, no_test_job_why: why,
    ci: {
      agent_session_runs: all.length - runs.length, runs: runs.length, runs_by_conclusion: runs.reduce((a, w) => ((a[w.conclusion || w.status] = (a[w.conclusion || w.status] || 0) + 1), a), {}),
      external_checks: [...new Set(external.map((k) => k.app))], other_checks: otherChecks, jobs: jobs.length, jobs_eligible: eligible.length,
      logs_tried: logsTried, logs_failed: logsFailed, capped: eligible.length > logsTried && !tests.every((t) => counts(match[t.path])),
      test_jobs: testJobs.map((j) => ({ ...j, run: clean(j.run), name: clean(j.name), lists: listsOut(j.lists) })),
    },
    file_status: status,
    evidence: Object.fromEntries(tests.map((t) => [t.path, match[t.path] || null])),
    base_only: tests.filter((t) => match[t.path]?.tier === 'base').length,
    merged_red: testJobs.some((j) => j.conclusion === 'failure'),
    merged_missing_test_job: cls === 'no test job found',
    read, // moved to lines.jsonl.gz before the row is written
  };
}

// ---------- recompute: the class from the kept lines alone ----------
// The live run's loop over a PR's job logs, from kept lines in the order it read them: recompute and the audit cases.
function judge(tests, jobs, eligible, external) {
  const match = {}; const testJobs = []; let logsTried = 0, logsFailed = 0;
  for (const j of jobs) {
    if (logsTried >= MAX_LOGS || tests.every((t) => counts(match[t.path]))) break;
    logsTried++;
    if (j.status !== 200) { logsFailed++; continue; }
    const tj = readJob({ id: j.id }, rebuild(j.lines), tests, match);
    if (tj) testJobs.push(tj);
  }
  return { match, testJobs, logsTried, logsFailed, ...classify({ tests, match, testJobs, logsFailed, logsTried, eligible: { length: eligible }, external }) };
}
function recomputePr(row, kept) {
  const tests = row.test_files.map((t) => ({ path: t.path, runner: t.runner }));
  const { match, testJobs, logsTried, logsFailed, status, cls } = judge(tests, kept.jobs, row.ci.jobs_eligible, row.ci.external_checks);
  const diffs = [];
  const same = (what, a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(what); };
  same('class', cls, row.class);
  same('file_status', status, row.file_status);
  same('evidence', Object.fromEntries(tests.map((t) => [t.path, match[t.path] || null])), row.evidence);
  same('test_jobs', testJobs.map((j) => [j.id, j.runners, listsOut(j.lists)]), row.ci.test_jobs.map((j) => [j.id, j.runners, j.lists]));
  same('logs', [logsTried, logsFailed], [row.ci.logs_tried, row.ci.logs_failed]);
  same('merged_red', row.merged_red, row.ci.test_jobs.some((j) => j.conclusion === 'failure')); // the report counts it
  return diffs;
}
const dayDir = (day) => path.join(DATA, ...day.split('-'));
const readJsonl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
function archivedDays(prefix = '') {
  if (!fs.existsSync(DATA)) return [];
  const out = [];
  for (const y of fs.readdirSync(DATA)) for (const m of fs.readdirSync(path.join(DATA, y))) for (const d of fs.readdirSync(path.join(DATA, y, m))) {
    const day = `${y}-${m}-${d}`;
    if (day.startsWith(prefix) && fs.existsSync(path.join(DATA, y, m, d, 'day.json'))) out.push(day);
  }
  return out.sort();
}
// One day's rows against its kept lines and its day.json: [rows, failures]. A control month is checked the same way,
// from its own folder and its run.json.
function recomputeDay(day, meta = JSON.parse(fs.readFileSync(path.join(dayDir(day), 'day.json'), 'utf8')), dir = dayDir(day)) {
  const rows = readJsonl(path.join(dir, 'prs.jsonl'));
  const kept = new Map(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'lines.jsonl.gz'))).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((k) => [`${k.repo}#${k.pr}`, k]));
  let bad = 0;
  const fail = (m) => { bad++; console.error(`recompute FAIL ${day} ${m}`); };
  for (const row of rows) {
    const k = kept.get(`${row.repo}#${row.pr}`);
    const diffs = k ? recomputePr(row, k) : ['no stored lines'];
    if (diffs.length) fail(`${row.agent} ${row.repo}#${row.pr}: ${diffs.join(', ')}`);
    // a control row's group follows its commit mark, and the stored text must still be that agent's under the rule
    if ((row.agent === 'control-marked') !== !!row.mark || markOf(row.mark?.match) !== (row.mark?.agent ?? null)) fail(`${row.agent} ${row.repo}#${row.pr}: commit mark ${JSON.stringify(row.mark?.match)} is not ${row.mark?.agent}'s, or the row is in the wrong group`);
    for (const [tool, text] of row.other_ai || []) if (!OTHER_AI.find(([t, re]) => t === tool && re.test(text))) fail(`${row.agent} ${row.repo}#${row.pr}: other_ai ${JSON.stringify(text)} is not ${tool}'s under the list`);
  }
  // a row lost from prs.jsonl leaves every other row valid: count them against what the run kept
  for (const [a, { kept: n }] of Object.entries(meta.agents)) { const got = rows.filter((r) => r.agent === a).length; if (got !== n) fail(`${a}: ${got} rows in prs.jsonl, ${dir === dayDir(day) ? 'day.json' : 'run.json'} kept ${n}`); }
  return [rows.length, bad];
}
// Every stored PR of the matching days; nothing to compare is a failure, not a pass.
function recompute(prefix = '') {
  let prs = 0, bad = 0;
  const days = archivedDays(prefix);
  for (const day of days) { const [n, b] = recomputeDay(day); prs += n; bad += b; }
  if (!prs) { console.error(`recompute FAIL: no archived PR matches "${prefix}"`); return false; }
  console.log(`recompute: ${prs - bad}/${prs} PRs over ${days.length} days give the stored class, file status and evidence`);
  for (const month of controlMonths(prefix)) { // the control sample of a month that has one, pilot or whole
    const dir = controlDir(month);
    const [n, b] = recomputeDay(`control ${month}`, JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')), dir);
    if (!n) console.error(`recompute FAIL control ${month}: a run.json and no PR`);
    console.log(`recompute: control ${month}: ${n - b}/${n} PRs give the stored class, file status and evidence`);
    bad += b + !n;
  }
  return !bad;
}

// ---------- control: one PR opened by a person's account in each repository the month measured ----------
// The first question about the index is what the same repositories do with PRs no agent opened. For each repository
// behind the month's headline rows, the PRs merged that month whose author is a person's account, that no GitHub App
// opened and whose body carries none of the six agents' marks are put in seeded order (sha-1 of seed, month,
// `control`, repository and PR number) and at most MAX_CONTROL are examined. The first to pass measure()'s keep rule
// with no agent's mark in any of its commits is the repository's control PR. The first to pass it with such a mark is
// kept beside it as `control-marked`: not a drawn sample, it exists only where the walk met one. The person may have
// used an AI tool: this says who opened the PR and what its commits name, not who wrote the code.
const CONTROL = path.join(HERE, 'control');
const MAX_CONTROL = 8; // control candidates examined per repository at most
// 1 read a PR's author, app and body only (21 of 50 control PRs had a marked commit). 2 reads the commits of a PR that
// passes the keep rule. 3 adds the commit shapes 2 missed (2 of its 213 control PRs named Cursor and Codex), Copilot
// Autofix, the 250-commit cap and `other_ai`.
const CONTROL_RULE = 3;
const controlDir = (month) => path.join(CONTROL, ...month.split('-'));
function controlMonths(prefix = '') {
  if (!fs.existsSync(CONTROL)) return [];
  const out = [];
  for (const y of fs.readdirSync(CONTROL)) for (const m of fs.readdirSync(path.join(CONTROL, y))) if (`${y}-${m}`.startsWith(prefix) && fs.existsSync(path.join(CONTROL, y, m, 'run.json'))) out.push(`${y}-${m}`);
  return out.sort();
}
// report.mjs keeps one headline row per repository per agent, so the repositories behind those rows are every
// repository the month's archive measured (report.mjs fails if a headline row's repository is not in the control's
// frame). Seeded order, so a run cut short with --limit took a random part. No repository is an error, not a sample.
function population(month) {
  const repos = [...new Set(archivedDays(month).flatMap((d) => readJsonl(path.join(dayDir(d), 'prs.jsonl'))).map((k) => k.repo))];
  if (!repos.length) throw new Error(`control ${month}: no archived PR, so no repository to match`);
  const at = (repo) => key(`${SEED}:${month}:control:${repo}`);
  return repos.sort((a, b) => (at(a) < at(b) ? -1 : 1));
}
// Why a merged PR cannot be a control PR, or null. An agent's mark is looked for first and more widely than identify()
// does: what the agents' searches match (AGENTS[].is) counts too, so a PR that links a Codex task or a Cursor run is
// left out even where the attribution rule would not call it that agent's.
const marked = (it) => identify(it) || AGENTS.find((a) => a.is({ user: { login: it.login }, app: it.app, body: it.body }))?.id || null;
function controlDrop(it) {
  const who = marked(it);
  if (who) return `agent mark (${who})`;
  if (it.type !== 'User') return `author is not a person's account (${it.type || 'unknown'})`;
  return it.app ? `opened by an app (${it.app})` : null; // the app is named: a seventh agent would show up here
}
// An agent's mark in a commit: the agent as its author, its committer or a co-author, or a trailer the agent's tool
// writes at the start of a line. It is read from who the commit names, never from its prose: a message that says
// "claude" or links a Codex task is a person's commit. Wider than the PR rule on purpose, as marked() is: Copilot in
// an editor, Copilot Autofix and the Codex CLI sign commits too, and a PR with any is not one without an agent's mark.
// The shapes are the ones seen: every commit answer of a month is swept for the six names before a shape is trusted
// to be missing (the 481 of 2026-11 gave the Cursor and Codex identities with a sandbox's address, Autofix under the
// code scanning bot's address, the two session trailers, and a co-author trailer behind an escaped line break).
const COMMIT_WHO = [
  ['copilot', /copilot-swe-agent\[bot\]|\+Copilot@users\.noreply\.github\.com|\bCopilot Autofix\b/],
  ['devin', /devin-ai-integration\[bot\]/],
  ['jules', /google-labs-jules\[bot\]/],
  ['cursor', /<(cursoragent|cursor)@cursor\.com>|\bcursor\[bot\]/],
  ['codex', /chatgpt-codex-connector\[bot\]|<(noreply|codex)@openai\.com>|\bcodex <codex@/i], // the last: the git name Codex with the address a sandbox gave it
  ['claude-code', /<noreply@anthropic\.com>|\bclaude\[bot\]/],
];
const COMMIT_FOOT = [ // matched up to the link's host or the trailer's name: what follows can name a session
  ['copilot', /^Copilot-Session: /],
  ['devin', /^Generated with \[Devin\]\(https:\/\/(app\.)?devin\.ai\b/],
  ['codex', /^Codex-Session: /],
  ['claude-code', /^(🤖\s*)?Generated with \[Claude Code\]\(https:\/\/claude\.(ai|com)\/|^Claude-Session: https:\/\/claude\.ai\/code\//],
];
// AI coding tools outside the six that a commit can name. A PR that names one stays a control PR (the control is
// defined by the six); its row says so in `other_ai` and the report counts them. Not every tool: the ones seen.
const OTHER_AI = [
  ['Factory Droid', /factory-droid\[bot\]/],
  ['Antigravity', /<antigravity@google\.com>/],
  ['opencode', /\bopencode\b/i],
  ['Grok', /\bgrok-?bot\b/i],
  ['Mistral Vibe', /<vibe@mistral\.ai>/],
  ['Hermes Agent', /\bHermes Agent </],
  ['an unnamed AI', /^Assisted-by: (Generative )?AI\b/i],
];
// [tool, the text that decided] for each such tool a PR's commits name: author, committer and the kept trailer lines.
function otherAi(commits) {
  const out = [];
  for (const [tool, re] of OTHER_AI) for (const c of commits) { const m = [c.author, c.committer, ...c.lines].map((s) => s.match(re)).find(Boolean); if (m) { out.push([tool, m[0]]); break; } }
  return out;
}
const markOf = (text) => [...COMMIT_WHO, ...COMMIT_FOOT].find(([, re]) => re.test(text || ''))?.[0] || null;
// [agent, the text that decided] for one commit, or null. Only that text is archived: it is the agent's, not a person's.
function commitMark(c) {
  // a co-author trailer counts wherever it sits in a kept line: some tools write the message with escaped line breaks
  for (const s of [c.author, c.committer, ...c.lines.filter((l) => /co-authored-by:/i.test(l))]) for (const [id, re] of COMMIT_WHO) { const m = s.match(re); if (m) return [id, m[0]]; }
  for (const l of c.lines) for (const [id, re] of COMMIT_FOOT) { const m = l.match(re); if (m) return [id, m[0]]; }
  return null;
}
// The agent most of a PR's marked commits name (AGENTS order on a tie), in how many of them, and the text that decided.
function commitsMark(commits) {
  const hits = commits.map(commitMark).filter(Boolean);
  if (!hits.length) return null;
  const n = (id) => hits.filter(([a]) => a === id).length;
  const agent = AGENTS.map((a) => a.id).sort((a, b) => n(b) - n(a))[0];
  return { agent, commits: n(agent), of: commits.length, match: hits.find(([a]) => a === agent)[1] };
}
// The cache keeps who each commit names and its trailer lines, nothing else of the message.
const slimCommits = (j) => j.map((c) => ({
  author: `${c.author?.login || ''} ${c.commit?.author?.name || ''} <${c.commit?.author?.email || ''}>`,
  committer: `${c.committer?.login || ''} ${c.commit?.committer?.name || ''} <${c.commit?.committer?.email || ''}>`,
  lines: (c.commit?.message || '').split('\n').map((l) => l.trim()).filter((l) => /-by:|generated with \[|^[\w-]+-session:/i.test(l)),
}));
// A PR's commits as GitHub lists them: 250 at most, so a PR with that many has more that were not read.
const COMMITS_CAP = 250;
async function prCommits(o, r, number, get = api) { // get: the self-test pages without GitHub
  const commits = [];
  for (let page = 1; page <= 3; page++) {
    const res = await get(`repos/${o}/${r}/pulls/${number}/commits?per_page=100&page=${page}`, slimCommits);
    if (res.status !== 200) return { status: res.status, commits };
    commits.push(...res.body);
    if (res.body.length < 100) break;
  }
  return { status: 200, commits };
}
// Bodies are most of a search answer and only one that carries a mark is read again, so the cache keeps those alone.
const slimControl = (j) => ({ total_count: j.total_count, items: (j.items || []).map((it) => {
  const x = { number: it.number, login: it.user?.login, type: it.user?.type, app: it.performed_via_github_app?.slug || null, body: it.body || '', merged_at: it.pull_request?.merged_at };
  return marked(x) ? x : { ...x, body: '' };
}) });
// The PRs a repository merged in the range, as far as the search serves them: 1,000 results a query. With `split`, a
// range busier than that comes back without items so the caller can read it in smaller ranges.
async function mergedIn(repo, range, split) {
  const items = [];
  for (let page = 1; ; page++) {
    const res = await api(searchUrl(`repo:${repo} is:pr is:merged merged:${range}`, page), slimControl);
    if (res.status !== 200) return { status: res.status, total: 0, items };
    const total = res.body.total_count;
    if (split && total > 1000) return { status: 200, total, items: null };
    items.push(...res.body.items);
    if (page === 10 || res.body.items.length < 100 || items.length >= total) return { status: 200, total, items };
  }
}
async function controlRepo(repo, month, io = { mergedIn, measure, prCommits }) { // io: the three that read GitHub, so the self-test walks without it
  const [o, r] = repo.split('/'); const t0 = Date.now(); const c0 = { ...calls }; const u0 = unanswered;
  const [y, m] = month.split('-'); const last = new Date(Date.UTC(+y, +m, 0)).getUTCDate();
  const range = (a, b) => `${month}-${String(a).padStart(2, '0')}T00:00:00Z..${month}-${String(b).padStart(2, '0')}T23:59:59Z`;
  let got = await io.mergedIn(repo, range(1, last), true);
  if (got.status === 200 && !got.items) { // more than 1,000 merged in the month: day by day; a day busier still is cut short (read < merged)
    const days = []; for (let d = 1; d <= last; d++) days.push(await io.mergedIn(repo, range(d, d)));
    got = { status: days.find((x) => x.status !== 200)?.status || 200, total: got.total, items: days.flatMap((x) => x.items) };
  }
  const [from, to] = range(1, last).split('..');
  const seen = new Map(); // by number: the pages of a search can overlap
  for (const it of got.items) if (it.merged_at >= from && it.merged_at <= to) seen.set(it.number, it);
  const excluded = {}; const eligible = [];
  for (const it of seen.values()) { const why = controlDrop(it); if (why) excluded[why] = (excluded[why] || 0) + 1; else eligible.push(it); }
  const at = (it) => key(`${SEED}:${month}:control:${repo}#${it.number}`);
  eligible.sort((a, b) => (at(a) < at(b) ? -1 : 1));
  const cands = []; let kept = null, marked = null;
  for (const [draw, it] of eligible.slice(0, MAX_CONTROL).entries()) {
    let res;
    try { res = await io.measure({ agent: 'control', repo, pr: it.number }, o, r, it.number); } catch (e) { res = { reason: `error ${String(e.message).slice(0, 60)}` }; }
    if (res.reason === 'kept') { // it passed the rule: now its commits. One that cannot be read clean is no control PR.
      const cm = await io.prCommits(o, r, it.number); const mark = commitsMark(cm.commits); const other = otherAi(cm.commits);
      if (cm.status !== 200) res = { reason: `commits http ${cm.status}` };
      else if (!cm.commits.length) res = { reason: 'no commit listed' };
      else if (!mark && cm.commits.length >= COMMITS_CAP) res = { reason: `commits cut short at ${COMMITS_CAP}` }; // the ones not listed could carry a mark
      else res = { ...res, commits: cm.commits.length, ...(mark && { mark }), ...(other.length && { other_ai: other }) };
    }
    cands.push({ agent: 'control', draw, repo, pr: it.number, reason: res.mark ? `agent mark in a commit (${res.mark.agent})` : res.reason });
    if (res.mark) marked ||= { month, draw, ...res, agent: 'control-marked' }; // the walk goes on: it counts among the MAX_CONTROL
    else if (res.reason === 'kept') { kept = { month, draw, ...res }; break; }
  }
  return {
    rule: CONTROL_RULE,
    frame: {
      repo, search: got.status, merged: got.total, read: seen.size, excluded, eligible: eligible.length, examined: cands.length, kept: kept ? kept.pr : null, marked: marked ? marked.pr : null,
      calls: { core: calls.core - c0.core, search: calls.search - c0.search }, unanswered: unanswered - u0, seconds: Math.round((Date.now() - t0) / 1000), at: new Date().toISOString(),
    },
    cands, kept, marked,
  };
}
// One month. Each finished repository leaves a file in the cache folder, so a run that stopped (or was cut with
// --limit) goes on from there, and a repository whose calls went unanswered is left for the next run unless
// --accept-unanswered. The archive is written from every finished repository; run.json is written last and says
// whether that is all of them. Nothing kept is a failure, as for a day.
async function controlRun(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) { console.error(`bad --control ${month}`); process.exit(2); }
  const [y, m] = month.split('-');
  if (Date.UTC(+y, +m, 1) > Date.now()) { console.error(`${month} has not ended in UTC`); process.exit(2); }
  const repos = population(month);
  const part = repos.slice(0, Number(arg('--limit', 0)) || repos.length);
  CACHE = arg('--cache-dir') || path.join(os.tmpdir(), 'green-index-cache');
  const state = path.join(CACHE, 'control', month);
  for (const d of ['api', 'logs', path.join('control', month)]) fs.mkdirSync(path.join(CACHE, d), { recursive: true });
  const pidFile = path.join(state, 'run.pid');
  const other = fs.existsSync(pidFile) ? +fs.readFileSync(pidFile, 'utf8') : 0;
  if (other) { let alive = true; try { process.kill(other, 0); } catch { alive = false; } if (alive) { console.error(`control ${month}: process ${other} is already running it (${pidFile})`); process.exit(2); } }
  fs.writeFileSync(pidFile, String(process.pid));
  PATIENT = true; LOGFILE = path.join(state, 'progress.log');
  const file = (repo) => path.join(state, key(repo) + '.json');
  const saved = (repo) => (fs.existsSync(file(repo)) ? JSON.parse(fs.readFileSync(file(repo), 'utf8')) : null);
  const todo = part.filter((repo) => saved(repo)?.rule !== CONTROL_RULE); // one finished under an earlier rule is walked again, over the answers the cache holds
  log(`control ${month}: pid ${process.pid}, rule ${CONTROL_RULE}, ${repos.length} repositories, ${part.length - todo.length} of ${part.length} done before, ${todo.length} to do`);
  const open = [];
  for (const [i, repo] of todo.entries()) {
    const before = saved(repo)?.frame;
    const res = await controlRepo(repo, month); const f = res.frame;
    if (f.unanswered && !args.includes('--accept-unanswered')) { open.push(repo); log(`${i + 1}/${todo.length} ${repo}: ${f.unanswered} calls got no answer, left for the next run`); continue; }
    log(`${i + 1}/${todo.length} ${repo}: ${res.kept ? res.kept.class : 'none kept'}${res.marked ? `, a ${res.marked.mark.agent} mark in a commit` : ''}, ${f.examined} examined of ${f.eligible} eligible of ${f.read} merged, ${f.calls.core} core and ${f.calls.search} search calls, ${f.seconds}s`);
    // the earlier walk's calls and time are part of what this answer cost, and its day is when most of the logs were read
    if (before) { f.calls.core += before.calls.core; f.calls.search += before.calls.search; f.seconds += before.seconds; f.since = before.since || before.at; }
    fs.writeFileSync(file(repo), JSON.stringify(res));
  }
  fs.rmSync(pidFile, { force: true });

  const done = repos.map(saved).filter((d) => d?.rule === CONTROL_RULE);
  const kept = done.filter((d) => d.kept).map((d) => d.kept); const marked = done.filter((d) => d.marked).map((d) => d.marked); const cands = done.flatMap((d) => d.cands);
  const rows = [...kept, ...marked];
  const dir = controlDir(month);
  fs.rmSync(path.join(dir, 'run.json'), { force: true }); // written last: until then the folder is not an archive
  if (!kept.length) { console.error(`control ${month}: nothing kept from ${cands.length} candidates in ${done.length} repositories: treat as a failure`); process.exit(1); }
  const lines = rows.map((k) => ({ repo: k.repo, pr: k.pr, jobs: k.read }));
  const logStatus = {};
  for (const k of rows) for (const j of k.read) logStatus[j.status] = (logStatus[j.status] || 0) + 1;
  for (const k of rows) delete k.read;
  const tried = Object.values(logStatus).reduce((a, b) => a + b, 0);
  const sum = (f) => done.reduce((a, d) => a + f(d.frame), 0);
  const run = {
    month, measured_from: done.map((d) => d.frame.since || d.frame.at).sort()[0], measured_to: done.map((d) => d.frame.at).sort().at(-1), seconds: sum((f) => f.seconds), complete: done.length === repos.length,
    sample: { seed: SEED, max_examine: MAX_CONTROL, max_logs: MAX_LOGS, rule: CONTROL_RULE },
    repositories: { population: repos.length, done: done.length, kept: kept.length, commit_marked: marked.length },
    api_calls: { core: sum((f) => f.calls.core), search: sum((f) => f.calls.search), unanswered: sum((f) => f.unanswered) },
    logs: { tried, by_status: logStatus, all_gone: tried > 0 && !logStatus[200] },
    agents: { control: { examined: cands.length, kept: kept.length }, 'control-marked': { kept: marked.length } }, // the shape recomputeDay counts rows against
    frame: done.map((d) => d.frame),
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prs.jsonl'), rows.map((k) => JSON.stringify(k)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'candidates.jsonl'), cands.map((k) => JSON.stringify(k)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'lines.jsonl.gz'), zlib.gzipSync(lines.map((k) => JSON.stringify(k)).join('\n') + '\n', { level: 9 }));
  const [n, bad] = recomputeDay(`control ${month}`, run, dir);
  if (bad) { console.error(`control ${month}: ${bad} failures over ${n} rows: no run.json written`); process.exit(1); }
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run, null, 1) + '\n');
  const by = kept.reduce((a, k) => ((a[k.class] = (a[k.class] || 0) + 1), a), {});
  console.log(`recompute: ${n}/${n} control PRs of ${month} give the stored class, file status and evidence`);
  log(`control ${month}: ${done.length} of ${repos.length} repositories done, ${kept.length} with a control PR (${Object.entries(by).map(([c, v]) => `${c} ${v}`).join(', ')}), ${marked.length} with a PR that passed the rule and has an agent's mark in a commit, ${cands.length} candidates examined, ${run.api_calls.core} core and ${run.api_calls.search} search calls`);
  if (!run.complete) log(`control ${month}: not complete${open.length ? ` (${open.length} repositories had calls without an answer)` : ''}: run.json says so and report.mjs leaves the control out`);
  if (open.length) process.exitCode = 1;
}

// ---------- self-test of the offline parts: each case must be able to fail ----------
function selfTest() {
  let n = 0;
  const ok = (c, m) => { n++; if (!c) { console.error('self-test FAIL:', m); process.exitCode = 1; } };
  ok(VITEST_FILE.test('src/a.test.ts') && !VITEST_FILE.test('src/__tests__/a.ts'), 'vitest naming');
  ok(JEST_FILE.test('src/__tests__/a.ts') && !JEST_FILE.test('src/a.test.mjs'), 'jest naming');
  ok(PYTEST_FILE.test('tests/test_a.py') && PYTEST_FILE.test('a_test.py') && !PYTEST_FILE.test('tests/conftest.py'), 'pytest naming');
  const log1 = cleanLog('﻿2026-11-20T10:11:12.1234567Z \x1b[32mPASS\x1b[39m \x1b[2msrc/\x1b[22m\x1b[1ma.test.ts\x1b[22m\n2026-11-20T10:11:12.2Z tests\\unit\\test_b.py::test_x PASSED\n x mytests/test_c.py');
  const lines = log1.split('\n');
  ok(findPath(lines, 'src/a.test.ts')?.tier === 'full', 'jest PASS line with colours');
  ok(findPath(lines, 'pkg/tests/unit/test_b.py')?.tier === 'suffix', 'windows path, monorepo prefix');
  ok(findPath(lines, 'tests/test_c.py')?.tier === 'base', 'no match inside another directory name');
  ok(findPath(lines, 'src/zzz.test.ts') === null, 'absent file');
  ok(INVOKED.pytest[0].test('==== test session starts ====') && !INVOKED.vitest.some((re) => re.test('added vitest@3.2.4')), 'invocation signatures');
  const py = (t) => INVOKED.pytest.some((re) => re.test(t));
  ok(py('532 passed in 23.55s') && py('==== 3 failed, 10 passed in 1.20s ====') && !py('  43 passed (3.8m)') && !py('Ran 12 tests in 0.5s'), 'pytest -q summary, not playwright or unittest');
  const li = (l) => listsFiles([l]);
  ok(li('tests/test_a.py ....F.   [ 40%]').py && li('[gw1] [ 10%] PASSED tests/test_a.py::test_x').py && !li('FAILED tests/test_a.py::test_x - AssertionError').py && !li('.......... [ 40%]').py, 'pytest lists passing files');
  ok(li(' ✓ src/a.test.ts (3 tests) 5ms').js && li('PASS src/__tests__/a.ts').js && !li(' Test Files  7 passed (7)').js, 'vitest and jest list passing files');
  ok(li('[gw1] [ 10%] PASSED tests/unit/test_a.py::test_x').pyDirs[0] === 'tests/unit' && sameDir('backend/tests/unit', 'tests/unit') && !sameDir('tests', 'tests_e2e') && !sameDir('tests', ''), 'pytest listed directories');
  const cp = ['copying tests/test_a.py -> pkg-0.1/tests', 'tests/test_b.py      104      8    92%', '    at fn (/w/src/c.test.ts:49:19)'];
  ok(findPath(cp, 'tests/test_a.py').kind === 'other' && !counts(findPath(cp, 'tests/test_a.py')) && counts(findPath(cp, 'tests/test_b.py')) && counts(findPath(cp, 'src/c.test.ts')), 'build copy lines do not count, coverage rows and stack frames do');
  // skipped tests did not run; Playwright and unittest -v lines do count
  const sk = ['tests/test_s.py sssss [ 75%]', 'tests/test_m.py ss.s [ 80%]', ' ↓ src/s.test.ts (1 test | 1 skipped)', 'tests/test_v.py::test_x SKIPPED (no db) [ 10%]'];
  ok(findPath(['tests/test_d.py sssss [ 27%]', '1.95s call     tests/test_d.py::test_x[a]'], 'tests/test_d.py').skipped && counts(findPath(['tests/test_e.py sss [ 27%]', 'tests/test_e.py ... [ 90%]'], 'tests/test_e.py')), 'a durations row is not a result; a later run is');
  ok(findPath(['tests/test_w.py sssss [ 27%]', 'tests/test_w.py::test_x[gpu]', '  /w/a.py:3: UserWarning: no gpu'], 'tests/test_w.py').skipped && counts(findPath(['tests/test_r.py ssssssss [ 30%]', 'ssssssss [ 31%]', '......s. [ 32%]'], 'tests/test_r.py')) && findPath(['tests/test_q.py ssssssss [ 30%]', 'tests/test_z.py .. [ 31%]'], 'tests/test_q.py').skipped, 'a warnings node id is not a result; a wrapped progress row is read on');
  ok(counts(findPath(['##[group]Run flake8 cl_ai test_cmd_ai.py --show-source', 'test_clear (test_cmd_ai.TestCLAI.test_clear) ... ok'], 'test_cmd_ai.py')), 'a unittest result behind a lint line that named the file first');
  ok(findPath(sk, 'tests/test_s.py').skipped && !counts(findPath(sk, 'tests/test_s.py')) && counts(findPath(sk, 'tests/test_m.py')) && findPath(sk, 'src/s.test.ts').skipped && findPath(sk, 'tests/test_v.py').skipped, 'all-skipped files are not ran');
  const pw = ['  ✓  1 [chromium] › e2e-tests/ai-chat.spec.ts:4:1 › chat opens (1.2s)', 'test_clear (test_cmd_ai.TestCLAI.test_clear) ... ok', 'test_db (pkg.tests.test_b.TestB.test_db) ... skipped \'no db\''];
  ok(INVOKED.playwright[0].test('Running 12 tests using 2 workers') && INVOKED.unittest[0].test('Ran 75 tests in 2.516s') && counts(findPath(pw, 'e2e-tests/ai-chat.spec.ts')) && counts(findPath(pw, 'test_cmd_ai.py')) && findPath(pw, 'pkg/tests/test_b.py').skipped && !findPath(['import tests.test_x failed'], 'tests/test_x.py'), 'playwright and unittest lines');
  // PR classes from fake jobs: each rule must be able to fail
  const T = (p, runner = 'pytest') => ({ path: p, runner });
  const J = (runners, lists) => ({ runners, lists: { js: false, pyDirs: [], ...lists } });
  const R = { tier: 'full', kind: 'result' };
  const cl = (x) => classify({ match: {}, testJobs: [], logsFailed: 0, eligible: [], external: [], ...x }).cls;
  ok(cl({ tests: [T('test_root.py')], testJobs: [J(['unittest'], { pyDirs: [''] })] }) === 'none ran', 'a root file against a root listing');
  ok(cl({ tests: [T('tests/test_a.py')], testJobs: [J(['pytest'])] }) === 'quiet log', 'quiet: pytest ran without printing file names');
  ok(cl({ tests: [T('tests/test_a.py')], testJobs: [J(['pytest'], { pyDirs: ['tests'] })] }) === 'none ran', 'none ran: pytest printed that directory, not this file');
  ok(cl({ tests: [T('src/a.test.ts', 'vitest')], testJobs: [J(['pytest'])] }) === 'none ran', 'none ran: the file\'s runner never ran');
  ok(cl({ tests: [T('tests/test_a.py'), T('tests/test_b.py')], match: { 'tests/test_a.py': R }, testJobs: [J(['pytest'], { pyDirs: ['tests'] })] }) === 'some ran', 'some ran: one ran, one confirmed not run');
  ok(cl({ tests: [T('tests/test_a.py'), T('tests/test_b.py')], match: { 'tests/test_a.py': R }, testJobs: [J(['pytest'])] }) === 'ran, rest unknown', 'one ran, the other quiet');
  ok(cl({ tests: [T('tests/test_a.py')], match: { 'tests/test_a.py': { ...R, skipped: true } }, testJobs: [J(['pytest'])] }) === 'none ran', 'all skipped counts as not ran');
  ok(cl({ tests: [T('tests/test_a.py')], testJobs: [J(['pytest'])], logsFailed: 1 }) === 'logs unavailable', 'an unreadable log blocks none ran');
  ok(cl({ tests: [T('a.test.ts', 'vitest')] }) === 'no test job found' && cl({ tests: [T('a.test.ts', 'vitest')], external: [{ app: 'circleci' }] }) === 'logs unavailable', 'no test job, or CI outside Actions');
  const oc = outsideChecks([{ app: 'circleci-checks', name: 'build' }, { app: 'gitguardian', name: 'GitGuardian Security Checks' }, { app: 'vercel', name: 'Vercel Preview Comments' }, { app: 'github-actions', name: 'test' }]);
  ok(oc.external.length === 1 && oc.otherChecks.join() === 'gitguardian,vercel', 'a secret scanner is not CI');
  ok(identify({ login: 'someone', app: 'claude', body: 'see https://chatgpt.com/codex/tasks/task_e_1' }) === 'claude-code' && identify({ login: 'someone', app: null, body: 'Applied from Codex Cloud task https://chatgpt.com/codex/tasks/task_e_1' }) === null && identify({ login: 'someone', app: 'chatgpt-codex-connector', body: '' }) === 'codex', 'author or app first, a Codex link alone is no one');
  ok(identify({ login: 'x', app: null, body: 'Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n<!-- coderabbit -->\n## Summary by CodeRabbit\n' + 'x'.repeat(400) }) === 'claude-code' && identify({ login: 'x', app: null, body: 'Fix.\n\nGenerated with [Claude Code](https://claude.ai/code)' }) === 'claude-code' && identify({ login: 'x', app: null, body: 'Detects footers such as "Generated with [Claude Code](https://claude.com/claude-code)".' }) === null, 'the Claude Code footer is a line of its own, a review bot may append after it');
  // new with the daily archive: slots cover the day, and the kept lines give back the class the whole log gave
  ok([1, 26, 800, 801, 1724, 2380, 20000, 1e7].every((t) => 24 % slotHoursFor(t) === 0) && slotHoursFor(26) === 24 && slotHoursFor(1724) === 8 && slotHoursFor(1e7) === 1, 'day slots divide 24 and shrink with volume');
  const fake = (logLines, tests, jobs = [{ id: 1 }]) => { // live read with `used`, then recompute from the kept lines only
    const match = {}; const tj = [];
    const read = jobs.map((j) => { const used = new Set(); keepSteps(logLines, used); const t = readJob(j, logLines, tests, match, used); if (t) tj.push(t); return { id: j.id, status: 200, lines: [...used].sort((a, b) => a - b).map((i) => [i, logLines[i]]) }; });
    const { status, cls } = classify({ tests, match, testJobs: tj, logsFailed: 0, eligible: jobs, external: [] });
    const row = { class: cls, file_status: status, merged_red: false, test_files: tests, evidence: Object.fromEntries(tests.map((t) => [t.path, match[t.path] || null])), ci: { jobs_eligible: jobs.length, external_checks: [], logs_tried: jobs.length, logs_failed: 0, test_jobs: tj.map((j) => ({ id: j.id, runners: j.runners, lists: listsOut(j.lists) })) } };
    return { row, read, kept: read.reduce((a, j) => a + j.lines.length, 0) };
  };
  const big = ['setup', '==== test session starts ====', ...Array(300).fill('noise line'), 'tests/test_k.py ssssssss [ 30%]', 'ssssssss [ 31%]', '......s. [ 32%]', 'tests/test_q.py ssss [ 40%]', ...Array(300).fill('more noise'), 'tests/unit/test_p.py::test_x PASSED [ 90%]', '', '  12 passed, 4 skipped in 3.10s'];
  const f1 = fake(big, [T('tests/test_k.py'), T('tests/test_q.py'), T('tests/unit/test_p.py'), T('tests/test_gone.py')]);
  ok(!recomputePr(f1.row, { jobs: f1.read }).length && f1.kept < 20 && f1.row.class === 'some ran', 'kept lines alone give the class back, skip rows read on, noise dropped');
  const f2 = fake(['Test Files', '  3 passed (3)', ' ✓ src/a.test.ts (2 tests) 4ms'], [T('src/a.test.ts', 'vitest'), T('src/b.test.ts', 'vitest')]);
  ok(!recomputePr(f2.row, { jobs: f2.read }).length && f2.row.class === 'some ran', 'a runner signature split over two lines is kept whole');
  const without = (s) => ({ jobs: f1.read.map((j) => ({ ...j, lines: j.lines.filter(([, t]) => !t.includes(s)) })) });
  ok(recomputePr(f1.row, without('session starts')).includes('class') && recomputePr(f1.row, without('test_p.py')).includes('file_status'), 'a kept line removed changes what is recomputed');
  const vt = (kept) => INVOKED.vitest[1].test(rebuild(kept).join('\n'));
  ok(rebuild([[3, 'a'], [4, 'b'], [9, 'c']]).join('|') === `a|b|${GAP}|c` && vt([[1, 'Test Files'], [2, '  3 passed (3)']]) && !vt([[1, 'Test Files'], [5, '  3 passed (3)']]), 'a gap splits runs that were not adjacent');
  const f3 = fake(['##[group]Run npm test', '> node --test', 'ok 1 - a'], [T('src/a.test.ts', 'vitest')]);
  ok(f3.row.class === 'no test job found' && f3.kept === 1 && !recomputePr(f3.row, { jobs: f3.read }).length, 'a job with no runner keeps its step command, which changes nothing');
  ok(recomputePr({ ...f1.row, merged_red: true }, { jobs: f1.read }).join() === 'merged_red', 'merged_red must follow the test jobs');
  ok(missingDays(['2026-11-01', '2026-11-03'], '2026-11-05').join() === '2026-11-02,2026-11-04,2026-11-05' && !missingDays([], '2026-11-05').length, 'missing days run from the first archived day to yesterday');
  // the control sample: who cannot be a control PR, an empty month, and its archive recomputed the way a day's is
  const P = (x) => controlDrop({ login: 'someone', type: 'User', app: null, body: 'Fix the parser.', ...x });
  ok(P({}) === null && /not a person/.test(P({ login: 'dependabot[bot]', type: 'Bot' })) && /not a person/.test(P({ type: undefined })) && P({ app: 'some-ci-app' }) === 'opened by an app (some-ci-app)', 'control: a person\'s account passes; a bot author or an app that opened the PR does not');
  ok([{ login: 'Copilot', type: 'Bot' }, { app: 'copilot-swe-agent' }, { app: 'chatgpt-codex-connector' }, { body: 'Fix.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)' }, { body: 'From https://cursor.com/background-agent?bcId=1' }, { body: 'Applied from https://chatgpt.com/codex/tasks/task_e_1' }].every((x) => /^agent mark/.test(P(x))), 'control: each agent\'s mark keeps a PR out, on a person\'s account too');
  let empty = ''; try { population('1999-01'); } catch (e) { empty = e.message; }
  ok(/no archived PR/.test(empty), 'control: a month with no archived PR is an error, not an empty population');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'green-control-'));
  const put = (rows, jobs) => { fs.writeFileSync(path.join(tmp, 'prs.jsonl'), rows.map((k) => JSON.stringify(k)).join('\n') + '\n'); fs.writeFileSync(path.join(tmp, 'lines.jsonl.gz'), zlib.gzipSync(JSON.stringify({ repo: 'o/r', pr: 1, jobs }) + '\n')); };
  const quiet = (fn) => { const e = console.error; console.error = () => {}; try { return fn(); } finally { console.error = e; } }; // the failures here are the point
  const rc = (rows, jobs, group = 'control') => { put(rows, jobs); return quiet(() => recomputeDay('control self-test', { agents: { [group]: { kept: 1 } } }, tmp)).join(); };
  const crow = { ...f1.row, agent: 'control', repo: 'o/r', pr: 1 };
  const got = [rc([crow], f1.read), rc([crow], without('test_p.py').jobs), rc([], f1.read)].join(' ');
  ok(got === '1,0 1,1 0,1', `control: its archive recomputes from its kept lines; one line less, or its row lost, fails (${got})`);
  const mrow = { ...crow, agent: 'control-marked', mark: { agent: 'claude-code', commits: 1, of: 2, match: '<noreply@anthropic.com>' } };
  const gotM = [rc([mrow], f1.read, 'control-marked'), rc([{ ...mrow, mark: { ...mrow.mark, match: '<someone@example.com>' } }], f1.read, 'control-marked'), rc([{ ...mrow, mark: { ...mrow.mark, agent: 'devin' } }], f1.read, 'control-marked'), rc([{ ...crow, mark: mrow.mark }], f1.read)].join(' ');
  const noted = [['Antigravity', '<antigravity@google.com>']];
  const gotO = [rc([{ ...crow, other_ai: noted }], f1.read), rc([{ ...crow, other_ai: [['Antigravity', '<someone@example.com>']] }], f1.read), rc([{ ...crow, other_ai: [['Some Tool', '<antigravity@google.com>']] }], f1.read)].join(' ');
  fs.rmSync(tmp, { recursive: true, force: true });
  ok(gotO === '1,0 1,1 1,1', `control: a row's other_ai recomputes; a text that is not that tool's, or a tool off the list, fails (${gotO})`);
  ok(gotM === '1,0 1,1 1,1 1,1', `control: a commit-marked row recomputes; a text that is no agent's, another agent's name, or a mark on a control row fails (${gotM})`);
  // a commit's mark: each agent as GitHub shows it in a commit, and a person's commit that only talks about one
  const person = { author: 'someone Some One <someone@example.com>', committer: 'web-flow GitHub <noreply@github.com>', lines: [] };
  const C = (...xs) => commitsMark(xs.map((x) => ({ ...person, ...x })));
  const jules = 'google-labs-jules[bot] google-labs-jules[bot] <161369871+google-labs-jules[bot]@users.noreply.github.com>';
  const seen = {
    copilot: [{ author: 'Copilot copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>' }, { lines: ['Co-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>'] },
      { lines: ['Co-authored-by: Copilot Autofix powered by AI <62310815+github-advanced-security[bot]@users.noreply.github.com>'] }, { lines: ['Copilot-Session: 00000000-0000-4000-8000-000000000000'] },
      { lines: ['Fix the layer matcher.\\n\\nCo-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>'] }], // the last: a message written with escaped line breaks
    devin: [{ lines: ['Co-Authored-By: Devin AI <158243242+devin-ai-integration[bot]@users.noreply.github.com>'] }, { lines: ['Generated with [Devin](https://devin.ai)'] }],
    jules: [{ author: jules, committer: jules }],
    cursor: [{ lines: ['Co-authored-by: Cursor <cursoragent@cursor.com>'] }, { author: 'cursoragent Cursor Agent <cursoragent@cursor.com>' }, { author: ' Cursor Agent <cursor@cursor.com>', committer: ' Cursor Agent <cursor@cursor.com>' }],
    codex: [{ lines: ['Co-authored-by: Codex <noreply@openai.com>'] }, { lines: ['Co-authored-by: chatgpt-codex-connector[bot] <199175422+chatgpt-codex-connector[bot]@users.noreply.github.com>'] },
      { author: 'codex Codex <codex@users.noreply.github.com>' }, { committer: ' Codex <codex@localhost>' }, { lines: ['Codex-Session: 00000000-0000-7000-8000-000000000000'] }],
    'claude-code': [{ lines: ['Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'] }, { committer: 'claude Claude <noreply@anthropic.com>' }, { lines: ['Claude-Session: https://claude.ai/code/session_01'] }],
  };
  const missed = AGENTS.flatMap((a) => (seen[a.id] || [{}]).filter((x) => C(x)?.agent !== a.id).map(() => a.id));
  ok(!missed.length, `control: each agent's mark in a commit is read, as author, committer, co-author or footer (missed: ${missed.join()})`);
  const prose = slimCommits([{ author: { login: 'someone' }, committer: { login: 'someone' }, commit: { author: { name: 'Some One', email: 'someone@example.com' }, committer: { name: 'Some One', email: 'someone@example.com' }, message: 'Ask claude to tidy the parser\n\nclaude and Copilot both suggested this, see https://chatgpt.com/codex/tasks/task_e_1\nand the text "Generated with [Claude Code](https://claude.com/claude-code)" in the docs.\n\nSigned-off-by: Some One <someone@example.com>\nCo-authored-by: Claude Monet <monet@example.com>' } }]);
  ok(prose[0].lines.length === 3 && commitsMark(prose) === null && C({}) === null && C({ lines: ['Co-authored-by: A Person <person@openai.com>'] }) === null && C({ author: 'codex-fan Codex Fan <codex.fan@example.com>' }) === null && C({ author: 'someone Cursor Fan <cursor@example.com>' }) === null && C({ lines: ['Fixed-by: the Copilot Autofix suggestion, by hand'] }) === null, 'control: a person\'s commit that only talks about an agent, or names a person there, has no mark');
  const tools = [{ ...person, author: 'antigravity-google-bot Antigravity <antigravity@google.com>' }, { ...person, lines: ['Assisted-by: AI <noreply@ai-assistant>', 'Co-authored-by: factory-droid[bot] <138933559+factory-droid[bot]@users.noreply.github.com>'] }];
  ok(JSON.stringify(otherAi(tools)) === JSON.stringify([['Factory Droid', 'factory-droid[bot]'], ['Antigravity', '<antigravity@google.com>'], ['an unnamed AI', 'Assisted-by: AI']]) && commitsMark(tools) === null && !otherAi([person]).length && !otherAi([{ ...person, ...seen['claude-code'][0] }]).length, 'control: a commit that names a tool outside the six is noted and is no mark; a person\'s commit and one of the six are not noted');
  const signed = slimCommits([{ author: { login: 'someone' }, committer: null, commit: { author: { name: 'Some One', email: 'someone@example.com' }, committer: { name: 'GitHub', email: 'noreply@github.com' }, message: 'Fix the parser\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n  Co-Authored-By: Claude <noreply@anthropic.com>' } }]);
  const most = C(seen.copilot[1], seen['claude-code'][0], seen['claude-code'][1]);
  ok(commitsMark(signed)?.agent === 'claude-code' && most.agent === 'claude-code' && most.commits === 2 && most.of === 3 && most.match === '<noreply@anthropic.com>', 'control: the mark is read from a commit as GitHub serves it; a PR is the agent most of its marked commits name, and only the agent\'s text is kept');
  // A workspace runner relays jest behind the package and task (re-reading the none ran rows of 2026-11, keycardai/typescript-sdk)
  const ws = fake(['##[group]Run pnpm -r run test', "packages/oauth test$ NODE_OPTIONS='--experimental-vm-modules' jest", 'packages/oauth test: PASS src/server/credentialDiscovery.test.ts', 'packages/oauth test: Test Suites: 26 passed, 26 total'], [T('packages/oauth/src/server/credentialDiscovery.test.ts', 'jest'), T('packages/oauth/src/server/gone.test.ts', 'jest')]);
  const tb = fake(['@baci/web:test: PASS stores/auth-store.test.ts (8.256 s)', '@baci/web:test: Test Suites: 1 passed, 1 total'], [T('apps/web/stores/auth-store.test.ts', 'jest')]);
  ok(ws.row.class === 'some ran' && !recomputePr(ws.row, { jobs: ws.read }).length && tb.row.class === 'all ran', `jest relayed by pnpm -r or turbo: ${ws.row.class}, ${tb.row.class}`);
  // Reading every none ran row of 2026-11 by hand: a log past the cap of MAX_LOGS is a log not read (n8io/baseline#788 ran
  // its file in job 41 of 53), and Playwright's dot reporter names no spec (Winfred01/restaurant-promotion-platform#74)
  const capped = (x) => cl({ eligible: { length: 53 }, logsTried: 40, ...x });
  ok(capped({ tests: [T('test/a.test.ts', 'vitest')], testJobs: [J(['vitest'], { js: true })] }) === 'logs unavailable' && capped({ tests: [T('test/a.test.ts', 'vitest')] }) === 'logs unavailable'
    && cl({ tests: [T('test/a.test.ts', 'vitest')], testJobs: [J(['vitest'], { js: true })], eligible: { length: 40 }, logsTried: 40 }) === 'none ran', 'a log past the cap was not read: no none ran, no "no test job"');
  const pwRun = ['Running 7 tests using 1 worker', '  7 passed (15.6s)', ' RUN  v5.1.0 /home/runner/work/r/r', ' ✓ src/a.test.ts (2 tests) 4ms', ' Test Files  1 passed (1)'];
  const dot = fake(pwRun, [T('e2e/b.spec.ts', 'vitest')]); const list = fake([...pwRun.slice(0, 1), '  ✓  1 [chromium] › e2e/c.spec.ts:3:5 › works (1.2s)', ...pwRun.slice(1)], [T('e2e/b.spec.ts', 'vitest')]);
  ok(dot.row.class === 'quiet log' && list.row.class === 'none ran' && !recomputePr(list.row, { jobs: list.read }).length, `Playwright without spec names leaves the job's JS list open: ${dot.row.class}, ${list.row.class}`);
  // The blind audit of 2026-11 (10 PRs from each of four stored classes, read by hand from the whole logs): each PR must
  // get the audit's class from the lines its decision reads. Two stay quiet log on purpose: their file is named only on
  // a command line, and a quiet result line does not confirm it ran (README "The 2026-11 audit").
  const audit = zlib.gunzipSync(fs.readFileSync(path.join(HERE, 'test', 'class-audit-2026-11.jsonl.gz'))).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  ok(audit.length === 40, `audit 2026-11: ${audit.length} cases, not 40`);
  for (const a of audit) { const got = judge(a.tests, a.jobs, a.eligible, a.external).cls; ok(got === a.expect, `audit ${a.id} ${a.repo}#${a.pr}: ${got}, the audit says ${a.expect}`); }
  console.log(process.exitCode ? 'self-test: failed' : `self-test: ${n} cases passed`);
}

// ---------- one day ----------
const DEADLINE = Date.now() + Number(arg('--minutes', 45)) * 60e3; // sampling stops this long after the run started, over every day it archives
async function archiveDay(d) {
  DAY = d;
  if (!/^\d{4}-\d\d-\d\d$/.test(DAY) || Number.isNaN(Date.parse(DAY))) { console.error(`bad --day ${DAY}`); process.exit(2); }
  if (Date.parse(`${DAY}T23:59:59Z`) >= Date.now()) { console.error(`${DAY} has not ended in UTC`); process.exit(2); }
  WINDOW = [`${DAY}T00:00:00Z`, `${DAY}T23:59:59Z`];
  const dir = dayDir(DAY);
  if (fs.existsSync(path.join(dir, 'day.json'))) { console.log(`day ${DAY} is already archived: skipped`); return; }
  CACHE = arg('--cache-dir') || path.join(os.tmpdir(), 'green-index-cache');
  for (const d of ['api', 'logs']) fs.mkdirSync(path.join(CACHE, d), { recursive: true });
  const t0 = Date.now(); calls.core = calls.search = 0; // day.json counts this day's calls only
  const pools = {};
  for (const a of AGENTS) { pools[a.id] = await drawPool(a); log(`${DAY} ${a.id}: pool ${pools[a.id].pool.length}`); }
  let late = false;
  const results = await Promise.all(AGENTS.map(async (a) => {
    const kept = [], cands = [];
    for (const [draw, c] of pools[a.id].pool.entries()) {
      // a candidate that turns out to be another agent's (or nobody's) PR does not use up the cap
      if (kept.length >= PER_AGENT || cands.filter((x) => !x.reason.startsWith('not this agent')).length >= MAX_EXAMINE) break;
      if (Date.now() > DEADLINE) { late = true; break; }
      let res;
      try { res = await examine(a, c); } catch (e) { res = { agent: a.id, repo: c.repo, pr: c.number, reason: `error ${String(e.message).slice(0, 60)}` }; }
      cands.push({ agent: a.id, draw, repo: c.repo, pr: c.number, reason: res.reason });
      if (res.reason === 'kept') kept.push({ day: DAY, draw, ...res });
    }
    log(`${DAY} ${a.id}: kept ${kept.length} of ${cands.length} drawn`);
    return { kept, cands };
  }));
  const kept = results.flatMap((x) => x.kept); const cands = results.flatMap((x) => x.cands);
  // An empty day is a bug until shown otherwise: nothing is written, so a later run tries the day again (main).
  if (!kept.length) { console.error(`${DAY}: nothing kept from ${cands.length} candidates: treat as a failure`); process.exit(1); }
  const lines = kept.map((k) => ({ repo: k.repo, pr: k.pr, jobs: k.read }));
  const logStatus = {};
  for (const k of kept) for (const j of k.read) logStatus[j.status] = (logStatus[j.status] || 0) + 1;
  for (const k of kept) delete k.read;
  const tried = Object.values(logStatus).reduce((a, b) => a + b, 0);
  const day = {
    day: DAY, measured_at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), api_calls: calls,
    sample: { seed: SEED, per_agent: PER_AGENT, max_examine: MAX_EXAMINE, pool: POOL, max_pages: MAX_PAGES, max_logs: MAX_LOGS },
    stopped_by_deadline: late,
    logs: { tried, by_status: logStatus, all_gone: tried > 0 && !logStatus[200] }, // logs GitHub no longer serves: the day's classes are "logs unavailable"
    agents: Object.fromEntries(AGENTS.map((a) => [a.id, {
      search_totals: pools[a.id].totals, pool: pools[a.id].pool.length,
      drawn: cands.filter((c) => c.agent === a.id).length, kept: kept.filter((k) => k.agent === a.id).length,
    }])),
    frame: Object.fromEntries(AGENTS.map((a) => [a.id, pools[a.id].frame])),
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prs.jsonl'), kept.map((k) => JSON.stringify(k)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'candidates.jsonl'), cands.map((k) => JSON.stringify(k)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'lines.jsonl.gz'), zlib.gzipSync(lines.map((k) => JSON.stringify(k)).join('\n') + '\n', { level: 9 }));
  const by = (a) => kept.filter((k) => k.agent === a).map((k) => k.class);
  for (const a of AGENTS) log(`${DAY} ${a.id}: ${by(a.id).length} kept (${Object.entries(by(a.id).reduce((m, c) => ((m[c] = (m[c] || 0) + 1), m), {})).map(([c, v]) => `${c} ${v}`).join(', ')})`);
  // the day must recompute from its own kept lines before it counts as done; if not, nothing of it stays to be committed
  const [n, bad] = recomputeDay(DAY, day);
  if (bad) { fs.rmSync(dir, { recursive: true, force: true }); console.error(`${DAY}: ${bad} failures over ${n} rows: nothing written`); process.exit(1); }
  fs.writeFileSync(path.join(dir, 'day.json'), JSON.stringify(day, null, 1) + '\n'); // last: its presence marks the day done
  console.log(`recompute: ${n}/${n} PRs of ${DAY} give the stored class, file status and evidence`);
  console.log(`archived ${DAY}: ${kept.length} PRs, ${calls.core} core and ${calls.search} search calls, ${day.seconds}s`);
}

// ---------- main ----------
// A quiet day is one slot of two pages: the pool must hold every repository the agent opened PRs in, whichever page
// the seed picks first (2026-11-01 Codex had 103 results and a pool of 2 under the pilot's one-page rule).
async function poolTest() {
  const real = searchFn; const day = DAY, win = WINDOW;
  DAY = '2026-11-01'; WINDOW = [`${DAY}T00:00:00Z`, `${DAY}T23:59:59Z`];
  const N = 103; // item i: repo r(i % 40); every odd item opened by the Codex app
  searchFn = async (q, page, per) => (/label:codex/.test(q) ? (per === 1 ? { total_count: N } : { total_count: N, items: Array.from({ length: Math.max(0, Math.min(100, N - (page - 1) * 100)) }, (_, k) => {
    const i = (page - 1) * 100 + k; return { number: i, repository_url: `https://api.github.com/repos/o/r${i % 40}`, user: { login: 'x' }, app: i % 2 ? 'chatgpt-codex-connector' : null, body: '', merged_at: `${DAY}T12:00:00Z` };
  }) }) : { total_count: 0, items: [] });
  const { pool, frame } = await drawPool(AGENTS.find((a) => a.id === 'codex'));
  searchFn = real; DAY = day; WINDOW = win;
  const ok = pool.length === 20 && frame.length === 2 && new Set(frame.map((f) => f.page)).size === 2;
  console[ok ? 'log' : 'error'](ok ? 'pool test: a two-page day yields all 20 repositories' : `self-test FAIL: pool ${pool.length} from ${frame.length} pages`);
  return ok;
}

// The choice in one repository, without GitHub: the month, seeded order, at most MAX_CONTROL examined, a PR that
// passes with a marked commit sends the walk on, and the walk stops at the first that passes clean. Then the reading
// of commits: every page, and a PR whose commits could not all be read (an error, or GitHub's cap) is no control PR.
async function controlTest() {
  const month = '2026-11', repo = 'o/r';
  const item = (number, x) => ({ number, login: 'someone', type: 'User', app: null, body: '', merged_at: `${month}-15T12:00:00Z`, ...x });
  const items = [...Array.from({ length: 14 }, (_, i) => item(i + 1)), item(15, { merged_at: '2026-12-01T00:00:01Z' }), item(16, { login: 'dependabot[bot]', type: 'Bot' }), item(17, { app: 'some-ci-app' }), item(18, { body: 'From https://cursor.com/background-agent?bcId=1' })];
  const at = (n) => key(`${SEED}:${month}:control:${repo}#${n}`); // the order is restated here, not taken from controlRepo
  const order = Array.from({ length: 14 }, (_, i) => i + 1).sort((a, b) => (at(a) < at(b) ? -1 : 1));
  const clean = { author: 'someone Some One <someone@example.com>', committer: 'web-flow GitHub <noreply@github.com>', lines: [] };
  const signed = { ...clean, lines: ['Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'] };
  const walk = (pass, marked, commitsOf) => controlRepo(repo, month, {
    mergedIn: async () => ({ status: 200, total: items.length, items }),
    measure: async (out) => (pass.includes(out.pr) ? { ...out, reason: 'kept', class: 'all ran', read: [] } : { ...out, reason: 'no test file in diff' }),
    prCommits: commitsOf || (async (o, r, n) => ({ status: 200, commits: [marked.includes(n) ? signed : clean] })),
  });
  const a = await walk([order[2], order[4], order[5]], [order[2]]); // the third passes with a marked commit, the fifth passes clean, the sixth is never reached
  const b = await walk([], []); // nothing passes: the walk ends at the limit
  const c = await walk([order[1], order[3]], [order[1], order[3]]); // the two that pass are both marked: no control PR, and the first of them is the one kept
  // commits served in pages of 100 through the real prCommits; `last` is the final commit of the PR
  const many = (k, last = clean) => [...Array.from({ length: k - 1 }, () => clean), last];
  const paged = (all, fail = 0) => (o, r, n) => prCommits(o, r, n, async (url) => { const p = +url.match(/page=(\d+)$/)[1]; return p === fail ? { status: 502, body: null } : { status: 200, body: all.slice((p - 1) * 100, p * 100) }; });
  const d = await walk(order.slice(0, 5), [], (o, r, n) => [
    paged(many(150), 2),                // the second page fails: not read, so not clean
    paged(many(COMMITS_CAP)),           // as many as GitHub lists and none marked: the rest is unknown
    paged(many(COMMITS_CAP, signed)),   // a mark among the listed ones is a mark all the same
    paged(many(101, signed)),           // the only mark is on the second page
    paged(many(101, { ...clean, author: 'antigravity-google-bot Antigravity <antigravity@google.com>' })), // clean of the six on both pages
  ][order.indexOf(n)](o, r, n));
  const gotD = [d.cands.map((k) => k.reason).join('|'), d.kept?.pr, d.kept?.commits, JSON.stringify(d.kept?.other_ai), d.marked?.pr, d.marked?.commits].join(' ');
  const wantD = [`commits http 502|commits cut short at ${COMMITS_CAP}|agent mark in a commit (claude-code)|agent mark in a commit (claude-code)|kept`, order[4], 101, '[["Antigravity","<antigravity@google.com>"]]', order[2], COMMITS_CAP].join(' ');
  const got = [a.frame.read, a.frame.eligible, a.cands.map((k) => k.pr).join(), a.cands.map((k) => k.reason[0]).join(''), a.kept?.pr, a.frame.kept, a.kept?.commits, a.marked?.pr, a.frame.marked, a.marked?.agent, a.marked?.mark.agent, b.cands.length, b.kept, b.marked, c.kept, c.marked?.pr, c.cands.length].join(' ');
  const want = [17, 14, order.slice(0, 5).join(), 'nnank', order[4], order[4], 1, order[2], order[2], 'control-marked', 'claude-code', MAX_CONTROL, null, null, null, order[1], MAX_CONTROL].join(' ');
  const ok = got === want && gotD === wantD && order.join() !== [...order].sort((x, y) => x - y).join();
  console[ok ? 'log' : 'error'](ok ? 'control test: one repository is walked in seeded order to the first PR that passes with clean commits, read on every page' : `self-test FAIL: control walk gave ${got} and ${gotD}, not ${want} and ${wantD}`);
  return ok;
}

// Days from the first archived one to `last` that have no day.json, oldest first.
function missingDays(done, last) {
  const out = [];
  for (let d = done[0]; d && d <= last; d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10)) if (!done.includes(d)) out.push(d);
  return out;
}
const BACKFILL = 14; // days a run without --day looks back for a missing day, well inside GitHub's default 90-day log retention

// Imported, it only lends its rules: the 2026-11 audit's fixture and re-judgement are built from them.
export { readJob, keepSteps, classify, judge, cleanLog, listsOut, counts, MAX_LOGS };
const imported = path.resolve(process.argv[1] || '') !== fileURLToPath(import.meta.url);
if (imported) { /* nothing runs */ }
else if (args.includes('--self-test')) { selfTest(); if (!(await poolTest())) process.exitCode = 1; if (!(await controlTest())) process.exitCode = 1; if (!recompute()) process.exitCode = 1; }
else if (args.includes('--recompute')) { if (!recompute(arg('--recompute', ''))) process.exitCode = 1; }
else if (args.includes('--control')) { try { await controlRun(arg('--control')); } catch (e) { console.error(/^control /.test(e.message) ? e.message : e.stack); process.exitCode = 1; } }
else if (arg('--day')) await archiveDay(arg('--day'));
else {
  // Yesterday, then the oldest missing day of the last 14: one a run, and only with a day's calls to spare and the time
  // for it, so a failed or skipped run is made up within days. A day missing longer than that fails the run, so it is
  // mailed instead of found in the month's report.
  const ago = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  await archiveDay(ago(1));
  const missing = missingDays(archivedDays(), ago(1));
  const fill = missing.find((d) => d >= ago(BACKFILL));
  if (fill) {
    const core = DEADLINE - Date.now() > 30 * 60e3 ? await coreLeft() : null; // a day takes up to 680 core calls and 10 minutes
    if (core?.remaining >= 800) await archiveDay(fill);
    else console.error(`${fill} is missing and not filled this run: ${core ? `${core.remaining} core calls left` : 'no time or no rate_limit answer'}`);
  }
  const old = missing.filter((d) => d < ago(BACKFILL));
  if (old.length) { console.error(`missing for more than ${BACKFILL} days, beyond what a run fills: ${old.join(', ')}`); process.exitCode = 1; }
}
