# green-index

Daily archive and monthly index of agent pull requests: did the changed tests run in CI.

The 2026-12-07 pilot measured 147 merged agent PRs once, from GitHub Actions job logs. GitHub deletes those logs after 90 days by default, and a repository can set a shorter period, so a PR merged in November 2026 stops being measurable around early February 2027. This repository measures each UTC day's PRs the day after they merge and keeps, for every PR it measures, the log lines its decision read. The class of a PR can then be recomputed after the logs are gone.

Public since 2026-12-13. Each month's edition is published at https://efaimo.com/green-index from its report in `reports/`. The files under `data/` keep, for every measured pull request, its repository, its number and the log lines the decision read, so any count can be recomputed after GitHub deletes the logs.

## Layout

```
green.mjs                       sample and measure one UTC day; --self-test; --recompute
report.mjs                      monthly report from the archive
data/YYYY/MM/DD/day.json        sample settings, search totals and slots read, API calls, log download status
data/YYYY/MM/DD/prs.jsonl       one row per measured PR (the pilot's data.jsonl row plus the day)
data/YYYY/MM/DD/candidates.jsonl every candidate drawn and why it was kept or dropped
data/YYYY/MM/DD/lines.jsonl.gz  per measured PR and per job log read: HTTP status, and the lines the decision read with their line numbers
control/YYYY/MM/run.json        the month's control sample: settings, API calls, and per repository what was merged, left out, examined and kept
control/YYYY/MM/prs.jsonl       one row per control PR, the same row a measured agent PR gets (`agent` is `control`, `month` in place of `day`, `commits` read, `other_ai` where they name a tool outside the six), then one row per repository for a PR that passed the rule with an agent's mark in a commit (`agent` is `control-marked`, `mark` says whose)
control/YYYY/MM/candidates.jsonl every control candidate examined and why it was kept or dropped
control/YYYY/MM/lines.jsonl.gz  the log lines each of those rows' decisions read, as for a day
reports/YYYY-MM.md              the month's numbers per agent and overall
test/class-audit-2026-11.jsonl.gz the 40 audited PRs of 2026-11, cut to the lines their decisions read: --self-test cases
reports/YYYY-MM.json            the same numbers as data
.github/workflows/daily.yml     03:17 UTC every day: self-test, archive yesterday and one missing day, commit
.github/workflows/monthly.yml   06:41 UTC on the 2nd: recompute last month, write its report, commit
```

`day.json` is written last, once the day's rows recompute from its kept lines, and a day that has one is skipped, so a run that died halfway or a second run of the same day does no harm.

## One day

The six agents, their search queries and the rule that decides whose PR it is are the pilot's (`records/research-2026-12-07-green-index/queries.md` in the efaimo workspace). The author login decides first, then the app that opened the PR. A body marker counts only for Claude Code, which opens PRs as the person; its footer must be a line of its own with the link.

| agent | search | kept when |
|---|---|---|
| Copilot coding agent | `author:app/copilot-swe-agent` | author `Copilot` |
| Devin | `author:app/devin-ai-integration` | author `devin-ai-integration[bot]` |
| Jules | `author:app/google-labs-jules` | author `google-labs-jules[bot]` |
| Cursor | `author:app/cursor`, `"cursor.com/background-agent" in:body` | author `cursor[bot]` or opened by the app `cursor` |
| Codex | `label:codex`, `"https://chatgpt.com/codex/tasks" in:body` | opened by the app `chatgpt-codex-connector` |
| Claude Code | `"Generated with Claude Code" in:body` | author `claude[bot]`, the app `claude`, or the footer line |

For each query the day is cut into slots of 1 to 24 hours (a length that divides 24) so that one slot holds about 800 results, because the search API returns at most 1,000 per query. The order of the slots, and of the pages inside each slot, comes from a fixed seed (20261207, mixed with the agent and the day), and pages are read in that order until about 120 repositories are in the pool or 12 pages have been read for the query. The pilot read one random page per slot, which over 30 days was enough; on a quiet day the whole day is one slot, and a short last page left 2026-11-01's Codex pool with 2 of the 18 repositories that the Codex app's 53 PRs of that day came from (19 with the body search). One PR per repository is kept as a candidate. The candidates are shuffled with the same seed and examined in that order until 5 are kept or 60 have been examined; a candidate that turns out to be another agent's PR does not count toward the 60.

A PR is kept when its diff adds or changes a file that vitest, jest or pytest collects by default, in a repository whose configuration at the PR base names that runner. Its head commit's Actions jobs are then read, at most 40 logs, and each changed test file is looked for on runner result lines and execution lines. The classes and their definitions are the pilot's: all ran, some ran, none ran, ran with the rest unknown, quiet log, no test job found, logs unavailable.

## The 2026-11 audit

Forty November PRs, ten from each of four stored classes, were read by hand from their whole logs without seeing the stored class. All ran and no test job held in all twenty. None ran held in 3 of 10 and quiet log in 6 of 10, and every miss was a file that ran and was not credited, or a session that ran nothing. The rule learned five things from it on 2026-12-13:

- `node --test`. Its reporters print test names, not files, so a run counts the files its command line names, as paths or globs, when the summary after the call counts tests. A call that names no file or a directory leaves the job unable to say which JS files ran, so another runner's list no longer makes the rest "not run". A job where node was the only JS runner and named its files says which ran.
- A file printed by its bare name counts when the runner states the root it is relative to and the file sits there: the vitest `RUN` line's directory, the pattern Cypress `Searched:`, the `-s` (or `-t`) directory of `unittest discover`.
- Cypress is a runner; its `Spec Ran:` lines are results and name every spec it ran.
- A pytest session stopped by `Interrupted: N errors during collection` ran no test. A job whose pytest summaries count no passed or failed test, and that ran no unittest, ran no Python file.
- Unchanged: a file named only on a command line, under a runner that prints no file names (`pytest -q` with xdist, say), stays quiet. Two audited PRs are such and stay quiet log.

`--self-test` replays the forty from `test/class-audit-2026-11.jsonl.gz`, which keeps only the lines the decisions read under the rule before and after the change; before the change 9 of them failed. The lines a decision reads now include each `node --test` call line and its summary, the root line a bare name was placed by, and the interrupted-session line.

The same day every November PR still none ran after that change was read by hand from its whole logs, this time knowing the class. Three of 30 did not hold, and with one gap seen on the way the rule learned three more things:

- jest relayed by a workspace runner, behind the package and task (`packages/oauth test: PASS src/a.test.ts` from `pnpm -r`, `@acme/web:test: PASS a.test.ts` from turbo, `@acme/core: Test Suites: 3 passed`), or wrapped in a log group (`##[group]PASS src/a.test.ts`), is jest.
- Playwright names a spec only on its list and line reporters (`› e2e/a.spec.ts:3:5 ›`). A job where it ran and named no spec can have run any JS file, so another runner's list there no longer makes the rest "not run".
- A PR with more eligible jobs than the 40 logs read (`MAX_LOGS`) has logs nobody read. A file found in none of the 40 is unread rather than "not run", and no test job among the 40 is not "no test job".

Rows whose class, file status or test jobs moved under the new rule were judged again from their whole logs where GitHub still served them, so their kept lines include the lines the new rule reads (the first Playwright line that names a spec, for one).

## Sample size

Five kept PRs per agent per day, so at most 30 a day. The size is set by the token, not by the runner.

Measured over the 36 days archived from 2026-11-01 to 2026-12-06: a day made 398 to 679 core API calls (median 535) and 9 to 34 search calls, and a kept PR cost about 22 core calls once the draws, diffs, runs, jobs and logs behind it are counted. GitHub documents the Actions `GITHUB_TOKEN` at 1,000 core requests an hour per repository; `rate_limit` reported 5,000 here, but the daily run stays under the documented 1,000 so it never has to wait for the hour to turn over. A run that also fills a missing day makes about twice as many, and starts that day only when `rate_limit` reports at least 800 core calls left. Ten a day per agent would need about 1,100 to 1,400 calls. Search is paced at one call every 2.2 seconds, under its 30 a minute. On the runner a day took 188 to 492 seconds (median 294), inside the ten minutes the job is meant to take.

Five a day gives at most 150 PRs per agent per month, but not 150 independent ones: the sample takes one PR per repository per agent per day, so a busy repository comes back on other days (in November 2026 one repository gave Codex 28 of its 117). The monthly report therefore counts twice. Its headline count keeps one PR per repository per agent for the month: of an agent's PRs from one repository, the one whose sha-1 of seed, month, agent, repository and PR number (`20261207:2026-11:codex:owner/name#12`) is lowest stands for the repository, whatever its class. Below that it keeps every PR measured. Every share carries a 95% interval with repositories as clusters (ratio estimator, linearized variance with G/(G-1) over G repositories, normal approximation). In November 2026 the headline all-ran share was 48.9% ±4.1 over 583 PRs, and over all 760 measured 52.0% ±5.5 (as revised on 2026-12-13; the first edition said 47.2% and 49.9%), where a simple random sample of 760 would claim ±3.6; per agent the headline intervals run from ±8.0 (Claude Code, 150 PRs) to ±15.2 (Jules, 42). Jules is the exception: from 2026-11-13 its public merged PRs fell to between 0 and 25 a day, so most days it has fewer than five candidates that change a test file.

## Control sample

The index measures agent PRs. What the same repositories do with PRs that no agent opened is the comparison a reader asks for first, and `node green.mjs --control YYYY-MM` takes it for a month.

- **Repositories.** Every repository behind the month's headline rows. The headline count keeps one PR per repository per agent, so these are all the repositories the month's archive measured (582 for November 2026).
- **Candidates.** For each repository the search API lists the PRs merged in the month (UTC). A PR is left out when its body or author carries an agent's mark, when its author is not a person's account (`type` other than `User`), or when a GitHub App opened it (`run.json` names the app, since other agents open PRs this way; the report names one only when it did so in three or more repositories, because a private app's name can be its owner's). An agent's mark is the attribution rule above and, more widely, anything the agents' searches match (a Codex task link, a Cursor run link, the Claude Code phrase), so a PR that only links a Codex task is not that agent's and is not a control PR either. A repository that merged more than 1,000 PRs in the month is read day by day.
- **Choice.** The candidates are ordered by the sha-1 of seed, month, `control`, repository and PR number (`20261207:2026-11:control:owner/name#12`) and examined in that order, at most 8. A candidate passes the agent sample's rule when its diff adds or changes a test file that vitest, jest or pytest collects by default, in a repository configured for that runner at the PR base. The commits of one that passes are read next, and the first with no agent's mark in any commit is the repository's control PR. A repository can end without one.
- **Commits.** An agent's mark in a commit is the agent as the commit's author, its committer or a co-author (`Co-authored-by:`), or a trailer line the agent's tool writes (the Claude Code and Devin footers, a `Claude-Session`, `Copilot-Session` or `Codex-Session` line). It is read from who the commit names and never from its prose, so a message that mentions an agent is a person's commit. Like the body rule it is wider than attribution: Copilot in an editor, Copilot Autofix and the Codex CLI sign commits too. The identities are patterns taken from commits seen, so a shape nobody has met gets through until a month's commit answers are swept for the six names. The first control PRs for November 2026 were chosen without reading commits, and 21 of 50 read afterwards had a marked one. The next run missed two identities a sandbox had set (`Cursor Agent <cursor@cursor.com>` and `Codex <codex@users.noreply.github.com>`), which a sweep of its 481 commit answers found. A PR whose commits could not all be read is not a control PR: an error on any page, or 250 commits, which is all GitHub lists. A PR that passes the rule and has a marked commit counts among the 8 and is not a control PR. The first one met in a repository is kept as `control-marked`, under the agent most of its marked commits name. Those rows are not a drawn sample: a repository has one only if the examination reached such a PR before it stopped.
- **Measurement.** The same function keeps and classes a control PR and an agent PR (`measure` in `green.mjs`), and the same lines are kept from its logs.
- **Other tools.** The six agents are not every AI coding tool. A control PR whose commits name another one stays a control PR, its row says which in `other_ai`, and the report counts them. The tools looked for are a list in `green.mjs` of those seen so far.
- **Words.** A control PR is a PR that a person's account opened and that carries none of the six agents' marks, in its body or in a commit. The person may have used an AI tool that leaves no mark, so it is not called code a person wrote.

The run reads only, like the daily one, and uses the local `gh` token. It waits when a rate limit is reached (search 30 a minute, core 5,000 an hour) instead of failing, and waits out an outage. Each finished repository leaves a file under `<cache-dir>/control/YYYY-MM/`, so a run that stopped goes on where it was, and with the cache a second run makes no call. The file says which rule the repository was examined under (`CONTROL_RULE` in `green.mjs`); one left by an earlier rule is examined again over the answers the cache holds, so changing the rule costs only the calls the new rule adds. A repository where a call ended with no answer (a server error after eight tries) is not finished and is asked again by the next run; `--accept-unanswered` takes such an answer as it is and counts it in `run.json`. Progress is appended to `<cache-dir>/control/YYYY-MM/progress.log`.

`run.json` is written last, after the control rows recompute from their kept lines, and carries `complete: true` only when every repository is finished. `--recompute` and `--self-test` check a control month the way they check a day. `report.mjs` adds the section "PRs opened by a person's account in the same repositories" and the `control` block of the JSON only for a complete run, and fails when the control was taken from other repositories than the headline rows', under an earlier rule, or when its rows disagree with the PR `run.json` names for each repository or with the reason `candidates.jsonl` gives for that PR; without a complete run the report is byte for byte what it was. The section has an unpaired table with the agent table's columns (the control PRs, the commit-marked PRs, and the agent PRs of the repositories with and without a control PR), and a paired one: each headline row beside its repository's control PR, with how many of an agent's headline rows have a pair, the two-by-two of "all ran", the difference in points with a 95% interval (repositories as clusters), and the classes crossed. Many repositories have no control PR. Of the 582 for November 2026, 252 merged no PR that got past the three exclusions: in 209 of them every merged PR carried an agent's mark, and in the other 43 a bot or an app opened the rest. The pairs are the repositories where people open PRs too.

## What is kept from a log

Not whole logs. For each job log a PR's decision read, `lines.jsonl.gz` keeps:

- the lines of the first match of each runner signature that matched (`RUN v3.2.4`, `Test Suites:`, `test session starts`, a pytest summary, `Running 12 tests using 2 workers`, `Ran 75 tests in 2.5s`);
- the first line showing that the job prints passing JS test files by name, and the first line for each Python directory it printed;
- every line that names a changed test file under any of its path variants, and the pytest progress rows that follow such a line;
- from 2026-12-07 on, every step command line (`##[group]Run <command>`) of each job log read, so a PR classed "no test job", which keeps no other line, can be judged again if a later rule learns another runner (`node --test`, bun, mocha) after GitHub has deleted the log. Days archived before 2026-12-07 keep only the lines above. Replaying with these lines the 13 days whose API answers and logs the backfill had cached locally gave the same `prs.jsonl` and `candidates.jsonl` byte for byte, and a day's `lines.jsonl.gz` grew by about 10 KB;
- the number of each line, so runs of lines that were not adjacent stay apart when the log is rebuilt.

The kept lines are other people's log text and stay as they were, en and em dashes included (32 in test names on four days up to 2026-12-06). The text this repository writes, the evidence lines in `prs.jsonl` and the reports, has none, and `report.mjs` fails if it finds one.

`node green.mjs --recompute` rebuilds each job from those lines alone and runs the same functions that read the full log. It must give the stored class, file status, evidence line, test jobs and `merged_red` for every PR, and each agent's rows in `prs.jsonl` must number what `day.json` says it kept. The daily run recomputes a new day before it writes its `day.json`, and `--self-test` recomputes the whole archive. Replaying the pilot's 147 PRs from the pilot's cache through this code gave the pilot's class, file status and evidence for all 147, and the kept lines alone gave them back too (1,301 lines in all).

## Running

```
node green.mjs --self-test                       # rule cases, then the whole archive recomputed
node green.mjs --cache-dir <dir>                 # yesterday, then one missing day of the last 14; needs an authenticated gh
node green.mjs --day 2026-12-06 --cache-dir <dir> # one day
node green.mjs --recompute 2026-11               # a year, a month or a day
node report.mjs --month 2026-11                  # writes reports/2026-11.md and .json
node green.mjs --control 2026-11 --cache-dir <dir> --max-per-hour 4000   # the month's control sample; run it again to go on
node green.mjs --control 2026-11 --cache-dir <dir> --limit 25            # the first 25 repositories in seeded order
```

On a token shared with other work, `--max-per-hour 2700 --search-gap-ms 3000` paces the calls. `--cache-dir` keeps every API answer and log, so a second run of the same day makes no network calls.

## Rules

- Toward other repositories this only reads: every call is `gh api -X GET`, and nothing is cloned or run.
- Commits are authored `efaimo ai <hello@efaimo.ai>`.
- A day where nothing is kept, or whose rows do not recompute from its kept lines, is a failure and is not written. A run without `--day` archives yesterday, then the oldest day of the last 14 that has no `day.json`: one such day a run, when `rate_limit` reports at least 800 core calls left and 30 minutes of the run's 45 remain, so a failed or skipped run is made up within days. A day missing for longer fails the run, and GitHub mails the failure. The commit step runs after a failed archive step too, so a day already archived in that run is kept.
- Changing a classification rule makes `--recompute` disagree with days archived under the old rule. That is intended: rebuild those days' rows from their kept lines in the same commit, or keep the old rule.

## Known limits

The pilot's limits carry over (`README.md` of the pilot, "로그 대조가 틀리는 경우" and "표본의 한계"): quiet reporters, default naming rules only, the head commit only, Actions only, and the search API's 1,000-result window that leans toward late-created PRs in a busy slot. Two are new with a daily sample. A repository can appear on several days of a month, once per day per agent; the report's headline count keeps one PR of it per agent ("Sample size"). Days archived well after the merge (the November backfill) can find logs that a repository with a short retention period has already deleted; those PRs are counted as logs unavailable. A runner is seen only by its own output: one run inside a wrapper that prints its own summary instead (a make target that prints one line per test directory, say) is not seen, and when another job lists only files of another language, a changed file of the hidden runner reads as not run (one November PR, read by hand in 2026-12).
