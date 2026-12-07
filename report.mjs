#!/usr/bin/env node
// Monthly Green Index from the daily archive. Aggregate numbers only: no repository, PR number or person.
//
//   node report.mjs --month YYYY-MM   writes reports/YYYY-MM.md (without --month: the previous UTC month)
//
// A month with no archived PR is an error, not an empty report.
import fs from 'node:fs';
import path from 'node:path';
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

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
const line = (name, ks) => {
  const n = (c) => ks.filter((k) => k.class === c).length;
  const und = UNDECIDED.reduce((a, c) => a + n(c), 0);
  return `| ${name} | ${ks.length} | ${n('all ran')} | ${n('some ran')} | ${n('none ran')} | ${n('no test job found')} | ${und} | ${ks.filter((k) => k.merged_red).length} |`;
};
const missing = Array.from({ length: inMonth }, (_, i) => String(i + 1).padStart(2, '0')).filter((d) => !days.includes(d));
const gone = meta.filter((d) => d.logs.all_gone).map((d) => d.day.slice(8));
const n = (c) => rows.filter((k) => k.class === c).length;
const decided = n('all ran') + n('some ran') + n('none ran');
const perDay = meta[0]?.sample.per_agent;
// one repository can be drawn on many days: say how much of each agent's month the largest one is
const most = (ks) => { const c = {}; for (const k of ks) c[k.repo] = (c[k.repo] || 0) + 1; return Math.max(0, ...Object.values(c)); };

const L = [
  `# Green Index, ${month}`,
  '',
  `Agent pull requests merged in ${month} (UTC) that added or changed test files, and whether those files ran in the CI of the PR's head commit. Built from the daily archive in \`data/${y}/${m}/\` by \`node report.mjs --month ${month}\`.`,
  '',
  `- Days archived: ${days.length} of ${inMonth}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}.`,
  `- Sample: up to ${perDay} PRs per agent per day, seeded, one PR per repository per agent per day.`,
  `- Days whose job logs GitHub no longer served when they were archived: ${gone.length ? gone.join(', ') : 'none'}.`,
  '',
  '| agent | PRs measured | all ran | some ran | none ran | no test job | undecided | merged with a failing test job |',
  '|---|---|---|---|---|---|---|---|',
  ...AGENTS.map(([id, name]) => line(name, rows.filter((k) => k.agent === id))),
  line('All', rows),
  '',
  `- Decided (all, some or none ran): ${decided} of ${rows.length}. None ran among the decided: ${n('none ran')} (${pct(n('none ran'), decided)}).`,
  `- No trace of the changed tests in the head commit's CI (none ran plus no test job): ${n('none ran') + n('no test job found')} of ${rows.length} (${pct(n('none ran') + n('no test job found'), rows.length)}).`,
  `- Undecided, by reason: ${UNDECIDED.map((c) => `${c} ${n(c)}`).join(', ')}.`,
  `- Merged with a failing test job: ${rows.filter((k) => k.merged_red).length} of ${rows.length} (${pct(rows.filter((k) => k.merged_red).length, rows.length)}).`,
  `- Repositories: ${new Set(rows.map((k) => k.repo)).size} for ${rows.length} PRs. The sample takes one PR per repository per agent per day, so a busy repository can recur across days. Most PRs from one repository: ${AGENTS.map(([id, name]) => { const ks = rows.filter((k) => k.agent === id); return `${name} ${most(ks)} of ${ks.length}`; }).join(', ')}.`,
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
fs.mkdirSync(path.join(HERE, 'reports'), { recursive: true });
fs.writeFileSync(path.join(HERE, 'reports', `${month}.md`), L.join('\n'));
console.log(`reports/${month}.md: ${rows.length} PRs over ${days.length} days`);
