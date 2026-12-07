# green-index

Daily archive and monthly index of agent pull requests: did the changed tests run in CI.

The 2026-12-07 pilot measured 147 merged agent PRs once, from GitHub Actions job logs. GitHub deletes those logs after 90 days by default, and a repository can set a shorter period, so a PR merged in November 2026 stops being measurable around early February 2027. This repository measures each UTC day's PRs the day after they merge and keeps, for every PR it measures, the log lines its decision read. The class of a PR can then be recomputed after the logs are gone.

Private. Nothing here is published. The monthly reports carry aggregate numbers only.

## Layout

```
green.mjs                       sample and measure one UTC day; --self-test; --recompute
report.mjs                      monthly report from the archive
data/YYYY/MM/DD/day.json        sample settings, search totals and slots read, API calls, log download status
data/YYYY/MM/DD/prs.jsonl       one row per measured PR (the pilot's data.jsonl row plus the day)
data/YYYY/MM/DD/candidates.jsonl every candidate drawn and why it was kept or dropped
data/YYYY/MM/DD/lines.jsonl.gz  per measured PR and per job log read: HTTP status, and the lines the decision read with their line numbers
reports/YYYY-MM.md              the month's numbers per agent and overall
.github/workflows/daily.yml     03:17 UTC every day: self-test, archive yesterday, commit
.github/workflows/monthly.yml   06:41 UTC on the 2nd: recompute last month, write its report, commit
```

`day.json` is written last, and a day that has one is skipped, so a run that died halfway or a second run of the same day does no harm.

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

For each query the day is cut into slots of 1 to 24 hours (a length that divides 24) so that one slot holds about 800 results, because the search API returns at most 1,000 per query. The order of the slots, and of the pages inside each slot, comes from a fixed seed (20261207, mixed with the agent and the day), and pages are read in that order until about 120 repositories are in the pool or 12 pages have been read for the query. The pilot read one random page per slot, which over 30 days was enough; on a quiet day the whole day is one slot, and a short last page left 2026-11-01's Codex pool with 2 repositories out of 39. One PR per repository is kept as a candidate. The candidates are shuffled with the same seed and examined in that order until 5 are kept or 60 have been examined; a candidate that turns out to be another agent's PR does not count toward the 60.

A PR is kept when its diff adds or changes a file that vitest, jest or pytest collects by default, in a repository whose configuration at the PR base names that runner. Its head commit's Actions jobs are then read, at most 40 logs, and each changed test file is looked for on runner result lines and execution lines. The classes and their definitions are the pilot's: all ran, some ran, none ran, ran with the rest unknown, quiet log, no test job found, logs unavailable.

## Sample size

Five kept PRs per agent per day, so at most 30 a day. The size is set by the token, not by the runner.

Measured over the 36 days archived from 2026-11-01 to 2026-12-06: a day made 398 to 679 core API calls (median 535) and 9 to 34 search calls, and a kept PR cost about 22 core calls once the draws, diffs, runs, jobs and logs behind it are counted. GitHub documents the Actions `GITHUB_TOKEN` at 1,000 core requests an hour per repository; `rate_limit` reported 5,000 here, but the daily run stays under the documented 1,000 so it never has to wait for the hour to turn over. Ten a day per agent would need about 1,100 to 1,400 calls. Search is paced at one call every 2.2 seconds, under its 30 a minute. On the runner a day took 188 to 492 seconds (median 294), inside the ten minutes the job is meant to take.

Five a day gives about 150 PRs per agent per month, which puts a monthly share near one half within about 8 points (95%), and about 750 overall, within about 4 points. Jules is the exception: from 2026-11-13 its public merged PRs fell to between 0 and 25 a day, so most days it has fewer than five candidates that change a test file.

## What is kept from a log

Not whole logs. For each job log a PR's decision read, `lines.jsonl.gz` keeps:

- the lines of the first match of each runner signature that matched (`RUN v3.2.4`, `Test Suites:`, `test session starts`, a pytest summary, `Running 12 tests using 2 workers`, `Ran 75 tests in 2.5s`);
- the first line showing that the job prints passing JS test files by name, and the first line for each Python directory it printed;
- every line that names a changed test file under any of its path variants, and the pytest progress rows that follow such a line;
- the number of each line, so runs of lines that were not adjacent stay apart when the log is rebuilt.

`node green.mjs --recompute` rebuilds each job from those lines alone and runs the same functions that read the full log. It must give the stored class, file status, evidence line and test jobs for every PR. The daily run recomputes the new day before it commits, and `--self-test` recomputes the whole archive. Replaying the pilot's 147 PRs from the pilot's cache through this code gave the pilot's class, file status and evidence for all 147, and the kept lines alone gave them back too (1,301 lines in all).

## Running

```
node green.mjs --self-test                       # rule cases, then the whole archive recomputed
node green.mjs --day 2026-12-06 --cache-dir <dir> # one day; needs an authenticated gh
node green.mjs --recompute 2026-11               # a year, a month or a day
node report.mjs --month 2026-11                  # writes reports/2026-11.md
```

On a token shared with other work, `--max-per-hour 2700 --search-gap-ms 3000` paces the calls. `--cache-dir` keeps every API answer and log, so a second run of the same day makes no network calls.

## Rules

- Toward other repositories this only reads: every call is `gh api -X GET`, and nothing is cloned or run.
- Commits are authored `efaimo ai <hello@efaimo.ai>`.
- A day where nothing is kept is a failure and is not written, so the next run tries it again.
- Changing a classification rule makes `--recompute` disagree with days archived under the old rule. That is intended: rebuild those days' rows from their kept lines in the same commit, or keep the old rule.

## Known limits

The pilot's limits carry over (`README.md` of the pilot, "로그 대조가 틀리는 경우" and "표본의 한계"): quiet reporters, default naming rules only, the head commit only, Actions only, and the search API's 1,000-result window that leans toward late-created PRs in a busy slot. Two are new with a daily sample. A repository can appear on several days of a month, once per day per agent. Days archived well after the merge (the November backfill) can find logs that a repository with a short retention period has already deleted; those PRs are counted as logs unavailable.
