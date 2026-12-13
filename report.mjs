#!/usr/bin/env node
// Monthly Green Index from the daily archive. Aggregate numbers only: no repository, PR number or person.
//
//   node report.mjs --month YYYY-MM   writes reports/YYYY-MM.md and .json (without --month: the previous UTC month)
//
// With a finished control sample in control/YYYY/MM/ (green.mjs --control) the report gains a section and the JSON a
// `control` block; without one, or with one still running, both are what they were.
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
// shareN is the share as numbers (what reports/YYYY-MM.json carries); share prints the same two numbers. A share is
// the mean of 0 and 1; meanN takes any value per row (the paired difference of the control section is -1, 0 or 1).
const meanN = (ks, val) => {
  if (!ks.length) return null;
  const g = new Map(); for (const k of ks) { const c = g.get(k.repo) || [0, 0]; c[0] += val(k); c[1]++; g.set(k.repo, c); }
  const p = ks.reduce((a, k) => a + val(k), 0) / ks.length;
  const ss = [...g.values()].reduce((a, [hits, n]) => a + (hits - p * n) ** 2, 0);
  return { pct: +(100 * p).toFixed(1), pm: g.size > 1 ? +((196 * Math.sqrt((g.size / (g.size - 1)) * ss)) / ks.length).toFixed(1) : null };
};
const shareN = (ks, yes) => meanN(ks, (k) => (yes(k) ? 1 : 0));
const share = (ks, yes) => {
  const s = shareN(ks, yes);
  return s ? `${s.pct.toFixed(1)}%${s.pm === null ? '' : ` ±${s.pm.toFixed(1)}`}` : '-';
};
const line = (name, xs) => `| ${name} | ${xs.length} | ${xs.filter(is('all ran')).length} | ${xs.filter(is('some ran')).length} | ${xs.filter(is('none ran')).length} | ${xs.filter(is('no test job found')).length} | ${xs.filter(is(...UNDECIDED)).length} | ${xs.filter((k) => k.merged_red).length} | ${share(xs, is('all ran'))} |`;
const head = (first, counted) => [`| ${first} | ${counted} | all ran | some ran | none ran | no test job | undecided | merged with a failing test job | all ran, share ±95% |`, '|---|---|---|---|---|---|---|---|---|'];
const table = (ks, counted) => [...head('agent', counted), ...AGENTS.map(([id, name]) => line(name, ks.filter((k) => k.agent === id))), line('All', ks)];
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

// The control sample (green.mjs --control): in each repository behind the headline rows, one PR that a person's account
// opened, whose body carries none of the six agents' marks and whose commits name none of them, kept and classed by the
// code that measures the agents' PRs. A PR that passed the same rule with an agent's mark in a commit is kept beside
// it as `control-marked` and gets one row of the unpaired table; the paired table is the clean control's alone.
// It is reported only once its run.json says the run finished; until then this report is what it was without it.
const cdir = path.join(HERE, 'control', y, m);
const crun = fs.existsSync(path.join(cdir, 'run.json')) ? JSON.parse(fs.readFileSync(path.join(cdir, 'run.json'), 'utf8')) : null;
let control = null;
if (crun?.complete) {
  const stored = fs.readFileSync(path.join(cdir, 'prs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const cs = stored.filter((k) => k.agent === 'control'); const ms = stored.filter((k) => k.agent === 'control-marked');
  const cands = fs.readFileSync(path.join(cdir, 'candidates.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const looked = new Set(crun.frame.map((f) => f.repo)); const behind = new Set(heads.map((k) => k.repo));
  const apart = [...behind].filter((r) => !looked.has(r)).length + [...looked].filter((r) => !behind.has(r)).length;
  // A control taken from other repositories, with another seed or under another rule is not this month's control, and
  // neither is one whose rows and run.json disagree: run.json's per repository ledger says which PR each group kept.
  // candidates.jsonl says why each examined PR was kept or dropped, so each row must be there under its own reason.
  const ledger = new Map(crun.frame.map((f) => [f.repo, f]));
  const said = new Map(cands.map((c) => [`${c.repo}#${c.pr}`, c.reason])); const saidKept = cands.filter((c) => c.reason === 'kept').length;
  const off = [
    crun.sample.rule !== 3 && `taken under rule ${crun.sample.rule || 1} and this report describes rule 3 (commits read, by the shapes swept from the month): run green.mjs --control ${month} again`,
    cs.some((k) => said.get(`${k.repo}#${k.pr}`) !== 'kept') && 'control: a row whose candidate line does not say kept',
    saidKept !== cs.length && `control: ${cs.length} rows for ${saidKept} candidate lines that say kept`,
    ms.some((k) => said.get(`${k.repo}#${k.pr}`) !== `agent mark in a commit (${k.mark?.agent})`) && 'control-marked: a row whose candidate line does not name the agent of its mark',
    stored.some((k) => !(k.commits >= 1)) && 'a row with no commit read',
    crun.sample.seed !== seed && `seed ${crun.sample.seed}`,
    apart && `${apart} repositories on one side only`,
    !cs.length && 'no control row',
    stored.length !== cs.length + ms.length && `${stored.length - cs.length - ms.length} rows of neither group`,
    cands.length !== crun.agents.control.examined && `${cands.length} candidate lines for ${crun.agents.control.examined} examined`,
    ...[[cs, 'kept', 'control'], [ms, 'marked', 'control-marked']].flatMap(([ks, col, group]) => [
      ks.length !== crun.agents[group]?.kept && `${group}: ${ks.length} rows for ${crun.agents[group]?.kept} kept`,
      new Set(ks.map((k) => k.repo)).size !== ks.length && `${group}: two rows from one repository`,
      ks.some((k) => ledger.get(k.repo)?.[col] !== k.pr) && `${group}: a row that is not the PR run.json names for its repository`,
      crun.frame.filter((f) => f[col] != null).length !== ks.length && `${group}: ${ks.length} rows for ${crun.frame.filter((f) => f[col] != null).length} repositories run.json gives one`,
    ]),
  ].filter(Boolean);
  if (off.length) { console.error(`${month}: the control does not match the archive: ${off.join('; ')}`); process.exit(1); }
  const of = new Map(cs.map((k) => [k.repo, k]));
  const same = heads.filter((k) => of.has(k.repo)); // the headline rows whose repository has a control PR
  const rest = heads.filter((k) => !of.has(k.repo)); // and those whose repository has none: the headline is the two together
  const pairs = same.map((k) => ({ repo: k.repo, agent: k.agent, a: k, c: of.get(k.repo) }));
  const ran = is('all ran');
  const cell = (agent, ps) => {
    const n = (f) => ps.filter(f).length; const d = meanN(ps, (p) => ran(p.a) - ran(p.c));
    return { agent, headline_rows: (agent === 'all' ? heads : heads.filter((k) => k.agent === agent)).length, pairs: ps.length, agent_all_ran: n((p) => ran(p.a)), control_all_ran: n((p) => ran(p.c)), both: n((p) => ran(p.a) && ran(p.c)), agent_only: n((p) => ran(p.a) && !ran(p.c)), control_only: n((p) => !ran(p.a) && ran(p.c)), neither: n((p) => !ran(p.a) && !ran(p.c)), difference: d && { points: d.pct, pm: d.pm } };
  };
  const cells = [...AGENTS.map(([id]) => cell(id, pairs.filter((p) => p.agent === id))), cell('all', pairs)];
  const GROUPS = ['all ran', 'some ran', 'none ran', 'no test job', 'undecided'];
  const grp = (k) => (k.class === 'no test job found' ? 'no test job' : UNDECIDED.includes(k.class) ? 'undecided' : k.class);
  const cross = GROUPS.map((a) => GROUPS.map((c) => pairs.filter((p) => grp(p.a) === a && grp(p.c) === c).length));
  const without = crun.frame.filter((f) => f.kept === null);
  // where the examination ended at the limit with candidates left, "none passed" is about the ones examined only
  const stopped = without.filter((f) => f.examined >= crun.sample.max_examine && f.eligible > f.examined).length;
  // control PRs whose commits name an AI coding tool outside the six (green.mjs OTHER_AI): they stay in the control
  const noted = cs.filter((k) => k.other_ai?.length); const toolCount = {};
  for (const k of noted) for (const [tool] of k.other_ai) toolCount[tool] = (toolCount[tool] || 0) + 1;
  const tools = Object.fromEntries(Object.entries(toolCount).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
  const why = { not_searchable: without.filter((f) => f.search !== 200).length, no_candidate: without.filter((f) => f.search === 200 && !f.eligible).length, none_passed: without.filter((f) => f.search === 200 && f.eligible && f.marked == null).length, only_commit_marked: without.filter((f) => f.marked != null).length };
  const sum = (f) => crun.frame.reduce((a, x) => a + f(x), 0);
  const out = (re) => sum((f) => Object.entries(f.excluded).reduce((a, [k, v]) => a + (re.test(k) ? v : 0), 0));
  const merged = { read: sum((f) => f.read), cut_short: crun.frame.filter((f) => f.read < f.merged).length, agent_mark: out(/^agent mark/), not_a_person: out(/^author is not/), opened_by_an_app: out(/^opened by an app/), candidates: sum((f) => f.eligible), examined: cands.length };
  merged.agent_mark_by_agent = Object.fromEntries(AGENTS.map(([id]) => [id, out(new RegExp(`^agent mark \\(${id}\\)$`))]));
  // an app is named only when it opened PRs in three or more of the repositories: a private app's name can be its owner's
  const apps = {};
  for (const f of crun.frame) for (const [k, v] of Object.entries(f.excluded)) { const slug = k.match(/^opened by an app \((.+)\)$/)?.[1]; if (slug) { apps[slug] ||= { app: slug, prs: 0, repositories: 0 }; apps[slug].prs += v; apps[slug].repositories++; } }
  merged.apps_in_three_or_more_repositories = Object.values(apps).filter((a) => a.repositories >= 3).sort((a, b) => b.prs - a.prs);
  const appsNamed = merged.apps_in_three_or_more_repositories.map((a) => `${a.app} ${num(a.prs)}`);
  const reasons = {}; for (const c of cands) reasons[c.reason] = (reasons[c.reason] || 0) + 1;
  // the candidates that passed the rule had their commits read; one with an agent's mark there is not a control PR
  merged.commit_mark_by_agent = Object.fromEntries(AGENTS.map(([id]) => [id, reasons[`agent mark in a commit (${id})`] || 0]));
  merged.commit_mark = Object.values(merged.commit_mark_by_agent).reduce((a, b) => a + b, 0);
  merged.commits_read = cs.length + merged.commit_mark;
  const noFile = reasons['no test file in diff'] || 0; const noRunner = reasons['no vitest/jest/pytest for the changed test files'] || 0;
  const dates = [...new Set([crun.measured_from.slice(0, 10), crun.measured_to.slice(0, 10)])].join(' to ');
  const clost = crun.logs.tried - (crun.logs.by_status[200] || 0);
  const pop = crun.repositories.population;
  const name = Object.fromEntries([...AGENTS, ['all', 'All']]);
  const diff = (d) => (d ? `${d.points > 0 ? '+' : ''}${d.points.toFixed(1)}${d.pm === null ? '' : ` ±${d.pm.toFixed(1)}`}` : '-');
  control = {
    rows: cs,
    md: [
      '## PRs opened by a person\'s account in the same repositories',
      '',
      `A control sample, taken by \`node green.mjs --control ${month}\` into \`control/${y}/${m}/\`. In each of the ${pop} repositories behind the headline count, the PRs merged in ${month} (UTC) whose author is a person's account, that no GitHub App opened and whose body carries none of the six agents' marks were put in seeded order, and at most ${crun.sample.max_examine} were examined by the code that measures the agent sample. The repository's control PR is the first that passes the agent sample's rule (its diff adds or changes a test file that vitest, jest or pytest collects by default, in a repository configured for that runner at the PR base) and has no agent's mark in a commit: none of its commits names one of the six agents as author, committer or co-author (Copilot Autofix counts as Copilot), or carries a trailer line an agent's tool writes. A PR whose commits could not all be read is not taken. One PR per repository. The person may have used an AI tool: the sample says who opened the PR and what its commits name, not who wrote the code.`,
      '',
      `- Repositories with a control PR: ${cs.length} of ${pop}. Of the other ${without.length}: ${why.no_candidate} merged no such PR in the month, ${why.none_passed} merged some but none of those examined passed the rule, ${why.only_commit_marked} had one or more pass the rule and each of those has an agent's mark in a commit (${stopped} of these ${why.none_passed + why.only_commit_marked} stopped at the limit of ${crun.sample.max_examine} with candidates left), ${why.not_searchable} could not be searched.`,
      `- PRs these repositories merged in the month, as far as the search served them: ${num(merged.read)}${merged.cut_short ? ` (cut short in ${merged.cut_short} repositories)` : ''}. Left out: ${num(merged.agent_mark)} with an agent's mark (${AGENTS.map(([id, nm]) => `${nm} ${num(merged.agent_mark_by_agent[id])}`).join(', ')}), ${num(merged.not_a_person)} whose author is not a person's account, ${num(merged.opened_by_an_app)} that another app opened${appsNamed.length ? ` (in three or more repositories: ${appsNamed.join(', ')})` : ''}. Candidates: ${num(merged.candidates)}, of which ${num(merged.examined)} were examined: ${noFile} with no test file in the diff, ${noRunner} with a test file and no vitest, jest or pytest configured for it, ${cands.length - merged.commits_read - noFile - noRunner} that could not be read, ${merged.commits_read} that passed the rule.`,
      `- Commits of the ${merged.commits_read} that passed the rule: ${merged.commit_mark} have an agent's mark in a commit (${AGENTS.map(([id, nm]) => `${nm} ${merged.commit_mark_by_agent[id]}`).join(', ')}; a PR with more than one agent's is counted for the one most of its marked commits name) and are not control PRs. The other ${cs.length} are the control PRs.`,
      `- The six agents are not every tool. Of the ${cs.length} control PRs, ${noted.length} have a commit that names an AI coding tool outside the six${noted.length ? ` (${Object.entries(tools).map(([t, c]) => `${t} ${c}`).join(', ')})` : ''}. They stay control PRs. The tools looked for are a list in \`green.mjs\` of the ones seen so far, not every tool there is.`,
      `- Job logs GitHub did not serve when these PRs were measured (${dates}): ${num(clost)} of ${num(crun.logs.tried)}${clost ? ` (${Object.entries(crun.logs.by_status).filter(([st]) => st !== '200').map(([st, c]) => `HTTP ${st} ${c}`).join(', ')})` : ''}.${crun.api_calls.unanswered ? ` API calls that got no answer and were accepted as such: ${crun.api_calls.unanswered}.` : ''}`,
      '',
      ...head('sample', 'PRs counted'),
      line('Opened by a person\'s account, no agent mark', cs),
      line('Opened by a person\'s account, an agent\'s mark in a commit', ms),
      line(`Agent PRs of the same ${cs.length} repositories (headline rows)`, same),
      line(`Agent PRs of the other ${new Set(rest.map((k) => k.repo)).size} repositories (headline rows)`, rest),
      '',
      `The second row is not a drawn sample. It is, for each of the ${ms.length} repositories where the examination met one, the first PR that passed the rule and has an agent's mark in a commit; ${ms.filter((k) => of.has(k.repo)).length} of those repositories also have a control PR. The notes below are for the first row.`,
      '',
      ...notes(cs),
      '',
      '### Paired by repository',
      '',
      `Each headline row beside the control PR of its repository: ${pairs.length} pairs over ${cs.length} repositories. A headline row has a pair only where its repository has a control PR, which is not a random part of the rows: the second column says how many of each agent's rows that is. A repository that two agents were drawn from gives two pairs with one control PR, so the intervals take the repository as the cluster.`,
      '',
      '| agent | headline rows | pairs | agent PR all ran | control PR all ran | both | agent PR only | control PR only | neither | agent minus control, points ±95% |',
      '|---|---|---|---|---|---|---|---|---|---|',
      ...cells.map((c) => `| ${name[c.agent]} | ${c.headline_rows} | ${c.pairs} | ${c.agent_all_ran} | ${c.control_all_ran} | ${c.both} | ${c.agent_only} | ${c.control_only} | ${c.neither} | ${diff(c.difference)} |`),
      '',
      'Method: the last column is the mean over the pairs of (agent PR all ran) minus (control PR all ran), in percentage points, with a 95% interval from the clustered variance used above (repositories as clusters, normal approximation, rough for small counts). The six agent rows are read together: with six intervals, one that leaves zero is weak evidence on its own.',
      '',
      `Class of the agent PR (rows) against the class of its repository's control PR (columns), ${pairs.length} pairs:`,
      '',
      `| agent PR \\ control PR | ${GROUPS.join(' | ')} | total |`,
      '|---|---|---|---|---|---|---|',
      ...GROUPS.map((a, i) => `| ${a} | ${cross[i].join(' | ')} | ${cross[i].reduce((x, v) => x + v, 0)} |`),
      `| total | ${GROUPS.map((_, j) => cross.reduce((x, r) => x + r[j], 0)).join(' | ')} | ${pairs.length} |`,
      '',
    ],
    json: {
      sample: { seed: crun.sample.seed, max_examined_per_repository: crun.sample.max_examine, measured_from: crun.measured_from, measured_to: crun.measured_to, rule: crun.sample.rule },
      repositories: { population: pop, with_control: cs.length, without: why, with_commit_marked: ms.length, with_both: ms.filter((k) => of.has(k.repo)).length, stopped_at_limit: stopped },
      other_ai_in_commits: { control_prs: noted.length, by_tool: tools },
      merged,
      examined_by_reason: reasons,
      logs: { tried: crun.logs.tried, not_served: clost, by_status: Object.fromEntries(Object.entries(crun.logs.by_status).filter(([st]) => st !== '200')) },
      unanswered_calls: crun.api_calls.unanswered,
      unpaired: { control: null, agents_same_repositories: null, agents_other_repositories: null, control_commit_marked: null }, // filled below, once counts() and block() exist
      paired: { pairs: pairs.length, repositories: cs.length, rows: cells, classes: { groups: GROUPS, agent_rows_by_control_columns: cross } },
      method: 'difference = mean over pairs of (agent PR all ran) minus (control PR all ran), percentage points; 95% interval from linearized variance with repositories as clusters, normal approximation',
    },
    same,
    rest,
    marked: ms,
  };
}

// Revisions of a month's edition after it was published. What a revision found (PRs read by hand, rows that changed
// class) is stated here; the old headline values are the first edition's, as it printed them at `first_edition`; the
// new values and the denominators are this report's own numbers.
const REVISIONS = {
  '2026-11': [{
    date: '2026-12-13', first_edition: '6bf8db6', read_by_hand: 40,
    changed_class: { agent: 37, control: 13, marked: 7 }, agent_moves: { more_run: 19, undecided: 13, none_ran: 5 },
    old: { all_ran: 275, all_ran_share: { pct: 47.2, pm: 4.1 }, none_ran: 24, no_trace: { n: 191, pct: 32.8 }, paired_difference: { points: 3.3, pm: 5.1 } }, // the first edition's
    text: (r, name) => [
      `This edition replaces the first one, published earlier the same day. That day ${r.read_by_hand} ${name} PRs were read by hand from their whole logs without their class in view, and then every PR still none ran was read the same way. The readings found test files that ran and were not credited, so the rule changed: it now reads \`node --test\` command lines, file names a runner prints relative to a root it states, Cypress, pytest sessions stopped during collection, jest relayed by workspace runners, and Playwright runs that name no spec. A PR with more eligible jobs than the 40 logs read can no longer be none ran or no test job. The rules are in \`README.md\`, "The ${month} audit".`,
      `Every ${name} row was judged again under the new rule, from its whole logs where GitHub still served them and from its kept lines otherwise. ${r.changed_class.agent.n} of the ${r.changed_class.agent.of} agent PRs changed class, as did ${r.changed_class.control.n} of the ${r.changed_class.control.of} control PRs and ${r.changed_class.marked.n} of the ${r.changed_class.marked.of} marked ones. Of the ${r.changed_class.agent.n}, ${r.agent_moves.more_run} now credit more files as run, ${r.agent_moves.undecided} became undecided because the logs read cannot show a file was absent, and ${r.agent_moves.none_ran} became none ran. In the headline count all ran went from ${r.headline.all_ran.old} to ${r.headline.all_ran.new} (${pm(r.headline.all_ran_share.old)} to ${pm(r.headline.all_ran_share.new)}), none ran from ${r.headline.none_ran.old} to ${r.headline.none_ran.new}, and the PRs with no trace of their changed tests in CI from ${r.headline.no_trace.old.n} (${r.headline.no_trace.old.pct.toFixed(1)}%) to ${r.headline.no_trace.new.n} (${r.headline.no_trace.new.pct.toFixed(1)}%). The paired difference with the control sample went from ${pts(r.paired_difference.old)} to ${pts(r.paired_difference.new)} points.`,
      `The first edition stays readable at ${r.first_edition_url}.`,
    ],
  }],
};
const pm = (x) => `${x.pct.toFixed(1)}% ±${x.pm.toFixed(1)}`;
const pts = (x) => `${x.points > 0 ? '+' : ''}${x.points.toFixed(1)} ±${x.pm.toFixed(1)}`;
const revisions = (REVISIONS[month] || []).map((v) => {
  const name = new Date(Date.UTC(+y, +m - 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const nt = heads.filter(is('none ran', 'no test job found')); const paired = control?.json.paired.rows.find((c) => c.agent === 'all').difference;
  const r = {
    date: v.date, first_edition: v.first_edition, first_edition_url: `https://github.com/efaimo-ai/green-index/blob/${v.first_edition}/reports/${month}.md`, read_by_hand: v.read_by_hand,
    changed_class: { agent: { n: v.changed_class.agent, of: rows.length }, control: { n: v.changed_class.control, of: control?.rows.length }, marked: { n: v.changed_class.marked, of: control?.marked.length } },
    agent_moves: v.agent_moves,
    headline: {
      all_ran: { old: v.old.all_ran, new: heads.filter(is('all ran')).length },
      all_ran_share: { old: v.old.all_ran_share, new: shareN(heads, is('all ran')) },
      none_ran: { old: v.old.none_ran, new: heads.filter(is('none ran')).length },
      no_trace: { old: v.old.no_trace, new: { n: nt.length, pct: shareN(heads, is('none ran', 'no test job found')).pct } },
    },
    paired_difference: { old: v.old.paired_difference, new: paired },
  };
  const moves = Object.values(v.agent_moves).reduce((a, b) => a + b, 0);
  if (moves !== v.changed_class.agent || !paired) { console.error(`${month}: revision ${v.date}: the agent moves add to ${moves}, not ${v.changed_class.agent}, or there is no paired difference`); process.exit(1); }
  return { ...r, text: v.text(r, name) };
});

const L = [
  `# Green Index, ${month}`,
  '',
  `Agent pull requests merged in ${month} (UTC) that added or changed test files, and whether those files ran in the CI of the PR's head commit. Built from the daily archive in \`data/${y}/${m}/\` by \`node report.mjs --month ${month}\`.`,
  '',
  `- Days archived: ${days.length} of ${inMonth}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}.`,
  `- Sample: up to ${perDay} PRs per agent per day, seeded, one PR per repository per agent per day.`,
  `- Job logs GitHub did not serve when the day was archived: ${num(lost)} of ${num(tried)}${lost ? ` (${Object.entries(byStatus).filter(([s]) => s !== '200').map(([s, c]) => `HTTP ${s} ${c}`).join(', ')})` : ''}, which left ${blocked} PRs undecided. Days with no log served at all: ${gone.length ? gone.join(', ') : 'none'}.`,
  '',
  ...revisions.flatMap((r) => [`## Revision, ${r.date}`, '', ...r.text.flatMap((p) => [p, '']), '']).slice(0, -1),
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
  ...(control ? control.md : []),
  '## Definitions',
  '',
  '- **PRs measured**: sampled PRs whose diff adds or changes a file that vitest, jest or pytest would collect by default, in a repository configured for that runner.',
  '- **all ran / some ran / none ran**: every, some or none of the changed test files appear on a runner result line or an execution line of a test job at the head commit, or on the command line of a `node --test` run that counted tests. A file whose tests were all skipped did not run. "some ran" and "none ran" need the rest confirmed absent from a job that prints file names.',
  '- **no test job**: no Actions job at the head commit invoked vitest, jest, pytest, Playwright, unittest, `node --test` or Cypress.',
  '- **undecided**: one file ran and the rest are unknown, or the runner printed no file names (`pytest -q`, xdist, dot reporters), or a log could not be read or lay past the 40 a PR reads.',
  '- **merged with a failing test job**: a test job at the head commit concluded `failure`.',
  '',
  'Agents are identified by the author or the app that opened the PR; Claude Code, which has no bot identity, by its footer line. The rules are in `green.mjs` and `README.md`.',
  '',
];
// house style: the report and the evidence lines this repository wrote carry no en or em dash; the kept log lines are
// other people's text and stay as they were (README "What is kept from a log")
const DASH = new RegExp(`[${String.fromCodePoint(0x2013, 0x2014)}]`);
const dashed = [...rows, ...(control ? control.rows : [])].filter((k) => Object.values(k.evidence).some((e) => e && DASH.test(e.line))).length;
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
  revisions,
  headline: block(heads),
  every: {
    ...block(rows),
    repositories: new Set(rows.map((k) => k.repo)).size,
    most_from_one_repository: Object.fromEntries(AGENTS.map(([id]) => { const ks = rows.filter((k) => k.agent === id); return [id, { n: most(ks), of: ks.length }]; })),
  },
};
if (control) {
  const one = (ks) => { const b = block(ks); return { ...b.rows.at(-1), agent: undefined, decided: b.decided, none_ran_among_decided: b.none_ran_among_decided, no_trace: b.no_trace, undecided_by_reason: b.undecided_by_reason }; };
  control.json.unpaired = { control: one(control.rows), agents_same_repositories: one(control.same), agents_other_repositories: one(control.rest), control_commit_marked: { ...one(control.marked), mark_by_agent: Object.fromEntries(AGENTS.map(([id]) => [id, control.marked.filter((k) => k.mark.agent === id).length])) } };
  J.control = control.json;
}
fs.writeFileSync(path.join(HERE, 'reports', `${month}.json`), `${JSON.stringify(J, null, 2)}\n`);
console.log(`reports/${month}.md: ${rows.length} PRs over ${days.length} days, ${heads.length} counted once per repository per agent${control ? `, ${control.rows.length} control PRs, ${control.marked.length} with an agent's mark in a commit` : ''}`);
