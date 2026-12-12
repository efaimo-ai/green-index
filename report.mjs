#!/usr/bin/env node
// Monthly Green Index from the daily archive. Aggregate numbers only: no repository, PR number or person.
//
//   node report.mjs --month YYYY-MM   writes reports/YYYY-MM.md (without --month: the previous UTC month)
//
// A month with no archived PR is an error, not an empty report.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const at = args.indexOf('--month');
const last = new Date(); last.setUTCDate(1); last.setUTCMonth(last.getUTCMonth() - 1);
const month = at >= 0 ? args[at + 1] : last.toISOString().slice(0, 7);
if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) { console.error(`bad --month ${month}`); process.exit(2); }
const [y, m] = month.split('-');
const dir = path.join(HERE, 'data', y, m);
const inMonth = new Date(Date.UTC(+y, +m, 0)).getUTCDate();

const AGENTS = [['copilot', 'Copilot'], ['devin', 'Devin'], ['jules', 'Jules'], ['cursor', 'Cursor'], ['codex', 'Codex'], ['claude-code', 'Claude Code']];
const UNDECIDED = ['ran, rest unknown', 'quiet log', 'logs unavailable'];
const days = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((d) => fs.existsSync(path.join(dir, d, 'day.json'))).sort();
const meta = days.map((d) => JSON.parse(fs.readFileSync(path.join(dir, d, 'day.json'), 'utf8')));
const rows = days.flatMap((d) => fs.readFileSync(path.join(dir, d, 'prs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
if (!rows.length) { console.error(`${month}: no archived PR in ${dir}`); process.exit(1); }

// The headline count takes one PR per repository per agent for the month: of an agent's PRs from one repository, the
// first in seeded order (sha-1 of seed, month, agent, repository and PR number) stands for it. README "Sample size".
const seed = meta[0].sample.seed;
const order = (k) => crypto.createHash('sha1').update(`${seed}:${month}:${k.agent}:${k.repo}#${k.pr}`).digest('hex');
const firsts = new Map();
for (const k of rows) { const id = `${k.agent} ${k.repo}`; const f = firsts.get(id); if (!f || order(k) < order(f)) firsts.set(id, k); }
const heads = [...firsts.values()];

const is = (...cs) => (k) => cs.includes(k.class);
const decided = is('all ran', 'some ran', 'none ran');
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
// A share with its 95% interval, repositories as clusters: one repository drawn on many days is not that many
// independent PRs. Ratio estimator, linearized variance with G/(G-1), normal approximation (rough for small counts).
// shareN is the share as numbers (what reports/YYYY-MM.json carries); share prints the same two numbers.
const shareN = (ks, yes) => {
  if (!ks.length) return null;
  const g = new Map(); for (const k of ks) { const c = g.get(k.repo) || [0, 0]; c[0] += yes(k) ? 1 : 0; c[1]++; g.set(k.repo, c); }
  const p = ks.filter(yes).length / ks.length;
  const ss = [...g.values()].reduce((a, [hits, n]) => a + (hits - p * n) ** 2, 0);
  return { pct: +(100 * p).toFixed(1), pm: g.size > 1 ? +((196 * Math.sqrt((g.size / (g.size - 1)) * ss)) / ks.length).toFixed(1) : null };
};
const share = (ks, yes) => {
  const s = shareN(ks, yes);
  return s ? `${s.pct.toFixed(1)}%${s.pm === null ? '' : ` ±${s.pm.toFixed(1)}`}` : '-';
};
const table = (ks, counted) => {
  const line = (name, xs) => `| ${name} | ${xs.length} | ${xs.filter(is('all ran')).length} | ${xs.filter(is('some ran')).length} | ${xs.filter(is('none ran')).length} | ${xs.filter(is('no test job found')).length} | ${xs.filter(is(...UNDECIDED)).length} | ${xs.filter((k) => k.merged_red).length} | ${share(xs, is('all ran'))} |`;
  return [
    `| agent | ${counted} | all ran | some ran | none ran | no test job | undecided | merged with a failing test job | all ran, share ±95% |`,
    '|---|---|---|---|---|---|---|---|---|',
    ...AGENTS.map(([id, name]) => line(name, ks.filter((k) => k.agent === id))),
    line('All', ks),
  ];
};
const notes = (ks) => {
  const dec = ks.filter(decided); const n = (c) => ks.filter(is(c)).length; const red = ks.filter((k) => k.merged_red).length;
  return [
    `- Decided (all, some or none ran): ${dec.length} of ${ks.length}. None ran among the decided: ${n('none ran')} (${share(dec, is('none ran'))}).`,
    `- No trace of the changed tests in the head commit's CI (none ran plus no test job): ${n('none ran') + n('no test job found')} of ${ks.length} (${share(ks, is('none ran', 'no test job found'))}).`,
    `- Undecided, by reason: ${UNDECIDED.map((c) => `${c} ${n(c)}`).join(', ')}.`,
    `- Merged with a failing test job: ${red} of ${ks.length} (${pct(red, ks.length)}).`,
  ];
};

const missing = Array.from({ length: inMonth }, (_, i) => String(i + 1).padStart(2, '0')).filter((d) => !days.includes(d));
const gone = meta.filter((d) => d.logs.all_gone).map((d) => d.day.slice(8));
const perDay = meta[0]?.sample.per_agent;
// one repository can be drawn on many days: say how much of each agent's month the largest one is
const most = (ks) => { const c = {}; for (const k of ks) c[k.repo] = (c[k.repo] || 0) + 1; return Math.max(0, ...Object.values(c)); };
// logs GitHub did not serve (deleted, or the repository's retention was shorter than the backfill's delay)
const byStatus = {}; for (const d of meta) for (const [s, c] of Object.entries(d.logs.by_status)) byStatus[s] = (byStatus[s] || 0) + c;
const tried = meta.reduce((a, d) => a + d.logs.tried, 0); const lost = tried - (byStatus[200] || 0);
const blocked = rows.filter((k) => UNDECIDED.includes(k.class) && Object.values(k.file_status).includes('unreadable')).length;
const num = (x) => x.toLocaleString('en-US');

const L = [
  `# Green Index, ${month}`,
  '',
  `Agent pull requests merged in ${month} (UTC) that added or changed test files, and whether those files ran in the CI of the PR's head commit. Built from the daily archive in \`data/${y}/${m}/\` by \`node report.mjs --month ${month}\`.`,
  '',
  `- Days archived: ${days.length} of ${inMonth}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}.`,
  `- Sample: up to ${perDay} PRs per agent per day, seeded, one PR per repository per agent per day.`,
  `- Job logs GitHub did not serve when the day was archived: ${num(lost)} of ${num(tried)}${lost ? ` (${Object.entries(byStatus).filter(([s]) => s !== '200').map(([s, c]) => `HTTP ${s} ${c}`).join(', ')})` : ''}, which left ${blocked} PRs undecided. Days with no log served at all: ${gone.length ? gone.join(', ') : 'none'}.`,
  '',
  '## One PR per repository per agent',
  '',
  `The headline count. A repository can be drawn on several days of the month; here it counts once for each agent, by the PR that comes first in seeded order. ${heads.length} of the ${rows.length} PRs measured. Each share carries a 95% interval with repositories as clusters (normal approximation, rough for small counts).`,
  '',
  ...table(heads, 'PRs counted'),
  '',
  ...notes(heads),
  '',
  '## Every PR measured',
  '',
  'One PR per repository per agent per day, as archived, so a busy repository counts once for every day it was drawn. The intervals treat repositories as clusters, which widens them where one repository gave an agent many PRs.',
  '',
  ...table(rows, 'PRs measured'),
  '',
  ...notes(rows),
  `- Repositories: ${new Set(rows.map((k) => k.repo)).size} for ${rows.length} PRs. Most PRs from one repository: ${AGENTS.map(([id, name]) => { const ks = rows.filter((k) => k.agent === id); return `${name} ${most(ks)} of ${ks.length}`; }).join(', ')}.`,
  '',
  '## Definitions',
  '',
  '- **PRs measured**: sampled PRs whose diff adds or changes a file that vitest, jest or pytest would collect by default, in a repository configured for that runner.',
  '- **all ran / some ran / none ran**: every, some or none of the changed test files appear on a runner result line or an execution line of a test job at the head commit. A file whose tests were all skipped did not run. "some ran" and "none ran" need the rest confirmed absent from a job that prints file names.',
  '- **no test job**: no Actions job at the head commit invoked vitest, jest, pytest, Playwright or unittest.',
  '- **undecided**: one file ran and the rest are unknown, or the runner printed no file names (`pytest -q`, xdist, dot reporters), or a log could not be read.',
  '- **merged with a failing test job**: a test job at the head commit concluded `failure`.',
  '',
  'Agents are identified by the author or the app that opened the PR; Claude Code, which has no bot identity, by its footer line. The rules are in `green.mjs` and `README.md`.',
  '',
];
// house style: the report and the evidence lines this repository wrote carry no en or em dash; the kept log lines are
// other people's text and stay as they were (README "What is kept from a log")
const DASH = new RegExp(`[${String.fromCodePoint(0x2013, 0x2014)}]`);
const dashed = rows.filter((k) => Object.values(k.evidence).some((e) => e && DASH.test(e.line))).length;
if (DASH.test(L.join('\n')) || dashed) { console.error(`${month}: an en or em dash in the report or in ${dashed} PRs' evidence lines`); process.exit(1); }
fs.mkdirSync(path.join(HERE, 'reports'), { recursive: true });
fs.writeFileSync(path.join(HERE, 'reports', `${month}.md`), L.join('\n'));

// The same numbers as data, for a page that must not retype them. Aggregates only, like the report.
const counts = (agent, xs) => ({
  agent, n: xs.length, all_ran: xs.filter(is('all ran')).length, some_ran: xs.filter(is('some ran')).length, none_ran: xs.filter(is('none ran')).length,
  no_test_job: xs.filter(is('no test job found')).length, undecided: xs.filter(is(...UNDECIDED)).length, merged_red: xs.filter((k) => k.merged_red).length,
  all_ran_share: shareN(xs, is('all ran')),
});
const block = (ks) => {
  const dec = ks.filter(decided); const n = (c) => ks.filter(is(c)).length; const red = ks.filter((k) => k.merged_red).length;
  return {
    n: ks.length,
    rows: [...AGENTS.map(([id]) => counts(id, ks.filter((k) => k.agent === id))), counts('all', ks)],
    decided: dec.length,
    none_ran_among_decided: { n: n('none ran'), ...shareN(dec, is('none ran')) },
    no_trace: { n: n('none ran') + n('no test job found'), ...shareN(ks, is('none ran', 'no test job found')) },
    undecided_by_reason: Object.fromEntries(UNDECIDED.map((c) => [c, n(c)])),
    merged_red: { n: red, pct: ks.length ? +((100 * red) / ks.length).toFixed(1) : null },
  };
};
const J = {
  month,
  days: { archived: days.length, in_month: inMonth, missing },
  sample: { seed, per_agent_per_day: perDay },
  logs: { tried, not_served: lost, by_status: Object.fromEntries(Object.entries(byStatus).filter(([s]) => s !== '200')), prs_left_undecided: blocked, days_with_no_log: gone },
  agents: AGENTS.map(([id, name]) => ({ id, name })),
  headline: block(heads),
  every: {
    ...block(rows),
    repositories: new Set(rows.map((k) => k.repo)).size,
    most_from_one_repository: Object.fromEntries(AGENTS.map(([id]) => { const ks = rows.filter((k) => k.agent === id); return [id, { n: most(ks), of: ks.length }]; })),
  },
};
fs.writeFileSync(path.join(HERE, 'reports', `${month}.json`), `${JSON.stringify(J, null, 2)}\n`);
console.log(`reports/${month}.md: ${rows.length} PRs over ${days.length} days, ${heads.length} counted once per repository per agent`);
