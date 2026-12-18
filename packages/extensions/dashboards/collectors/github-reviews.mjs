#!/usr/bin/env node
// Collects GitHub review and issue state for one repository into a dashboard
// report, using the authenticated GitHub CLI (`gh`). Read-only: it lists and
// queries, it never comments, labels or merges.
//
//   node github-reviews.mjs --repo owner/name --out reports/github.json
//
// Rows (kind: fields):
//   source: target                                 repository identity
//   window: start, days                            the flow window
//   total:  metric, value, complete                open_issues, open_prs, draft_prs, awaiting_review,
//                                                  approved_unmerged, unanswered_reports
//   pr:     number, title, url, author, createdAt, waitingOn, reviewState, waitingSince, waitingHours,
//           lastContributorUpdate, lastMaintainerReply, checksPassed, checksFailed,
//           checksPending, checksSkipped, additions, deletions, changedFiles, labels, urgent
//   issue:  number, title, url, author, createdAt, lastUpdate, firstMaintainerReply,
//           waitingOn, waitingSince, waitingHours, labels, reactions, isBug, urgent
//   event:  type, number, at                       issue_opened, issue_closed, pr_opened, pr_merged
//   coverage: series, start, complete, count       one per event series that was read
//   gap:    part                                   a part that could not be read this run
//
// Definitions. A maintainer is an OWNER, MEMBER or COLLABORATOR on any comment
// or review in the data read, plus anyone named with --maintainer. Drafts are
// excluded from the review queue. Review decisions come first (see
// reviewDecision): an outstanding change request newer than the author's latest
// update waits on the contributor; a newer approval waits on a maintainer to
// merge; a maintainer comment with no decision is "unknown"; otherwise the PR
// awaits review by a maintainer.
// An issue is an unanswered report when its author is not a maintainer and no
// maintainer has commented. Totals derived from a list are complete only when
// the list covered every open item.
import { buildReport, hoursBetween, integerOption, iso, isoOrNull, isMain, main, nowFrom, row, runJson, safeUrl } from './lib/report.mjs';

const USAGE = `Usage: node github-reviews.mjs --repo OWNER/NAME --out FILE [options]

  --repo OWNER/NAME     repository to read (required)
  --out FILE            report path, written atomically; - for stdout (required)
  --days N              flow window in days (default 30)
  --pr-limit N          most open PRs to read (default 200)
  --issue-limit N       most open issues to read (default 500)
  --maintainer LOGIN    treat LOGIN as a maintainer (repeatable)
  --now ISO             collection time, for reproducible runs

Needs an authenticated GitHub CLI (gh auth status).`;

const SPEC = {
  repo: { required: true },
  out: { required: true },
  days: { default: '30' },
  'pr-limit': { default: '200' },
  'issue-limit': { default: '500' },
  'event-limit': { default: '1000' },
  maintainer: { multiple: true },
  now: {},
};

const MAINTAINER_ROLES = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const PR_FIELDS = ['number', 'title', 'url', 'author', 'createdAt', 'waitingOn', 'reviewState', 'waitingSince', 'waitingHours',
  'lastContributorUpdate', 'lastMaintainerReply', 'checksPassed', 'checksFailed', 'checksPending', 'checksSkipped',
  'additions', 'deletions', 'changedFiles', 'labels', 'urgent'];
const ISSUE_FIELDS = ['number', 'title', 'url', 'author', 'createdAt', 'lastUpdate', 'firstMaintainerReply',
  'waitingOn', 'waitingSince', 'waitingHours', 'labels', 'reactions', 'isBug', 'urgent'];
export const ROW_FIELDS = { source: ['target'], window: ['start', 'days'], total: ['metric', 'value', 'complete'], pr: PR_FIELDS, issue: ISSUE_FIELDS, event: ['type', 'number', 'at'], coverage: ['series', 'start', 'complete', 'count'], gap: ['part'] };
const URGENT_LABELS = /^(priority:\s*(high|critical|p0|p1)|p0|p1|critical|urgent|regression)$/i;

function login(actor) {
  return actor && typeof actor.login === 'string' ? actor.login : null;
}

function latest(times) {
  const valid = times.map((t) => (t ? Date.parse(t) : NaN)).filter((t) => !Number.isNaN(t));
  return valid.length ? Math.max(...valid) : null;
}

function earliest(times) {
  const valid = times.map((t) => (t ? Date.parse(t) : NaN)).filter((t) => !Number.isNaN(t));
  return valid.length ? Math.min(...valid) : null;
}

function labelNames(item) {
  return (item.labels || []).map((label) => label && label.name).filter((name) => typeof name === 'string');
}

export function maintainersFrom(items, extra = []) {
  const set = new Set(extra);
  for (const item of items) {
    for (const entry of [...(item.comments || []), ...(item.reviews || [])]) {
      if (MAINTAINER_ROLES.has(entry.authorAssociation) && login(entry.author)) set.add(login(entry.author));
    }
  }
  return set;
}

function checkCounts(rollup) {
  const counts = { passed: 0, failed: 0, pending: 0, skipped: 0 };
  for (const check of rollup || []) {
    const conclusion = String(check.conclusion || check.state || '').toUpperCase();
    const status = String(check.status || '').toUpperCase();
    if (check.__typename === 'CheckRun' && status && status !== 'COMPLETED') counts.pending++;
    else if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL') counts.passed++;
    else if (conclusion === 'SKIPPED') counts.skipped++;
    else if (conclusion === 'PENDING' || conclusion === 'EXPECTED' || conclusion === '') counts.pending++;
    else counts.failed++;
  }
  return counts;
}

/**
 * Who a PR waits on, from maintainers' review decisions first and reply times
 * second. Each maintainer's latest APPROVED, CHANGES_REQUESTED or DISMISSED
 * review is their decision.
 *
 * - changes_requested: an outstanding change request is newer than the
 *   author's latest update. Waits on the contributor.
 * - approved: an approval is newer than the author's latest update and no
 *   change request is. Waits on a maintainer to merge.
 * - commented: a maintainer comment or COMMENTED review is the latest word,
 *   with no decision. Whether the contributor must act is unknown.
 * - awaiting_review: the author's update is the latest word. Waits on a maintainer.
 */
export function reviewDecision(reviews, isMaintainer, lastContributor, lastMaintainer) {
  const decisions = new Map();
  for (const review of reviews) {
    if (!isMaintainer(review)) continue;
    const state = String(review.state || '').toUpperCase();
    const at = Date.parse(review.submittedAt);
    if (Number.isNaN(at) || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) continue;
    const who = login(review.author);
    const previous = decisions.get(who);
    if (!previous || at >= previous.at) decisions.set(who, { state, at });
  }
  const newest = (state) => {
    const times = [...decisions.values()].filter((d) => d.state === state).map((d) => d.at);
    return times.length ? Math.max(...times) : null;
  };
  const contributor = lastContributor ?? -Infinity;
  const requested = newest('CHANGES_REQUESTED');
  const approved = newest('APPROVED');
  if (requested !== null && requested >= contributor) return { reviewState: 'changes_requested', waitingOn: 'contributor', since: requested };
  if (approved !== null && approved >= contributor) return { reviewState: 'approved', waitingOn: 'maintainer', since: approved };
  if (lastMaintainer !== null && lastMaintainer >= contributor) return { reviewState: 'commented', waitingOn: 'unknown', since: lastMaintainer };
  return { reviewState: 'awaiting_review', waitingOn: 'maintainer', since: lastContributor };
}

export function prRow(pr, maintainers, now, repoPrefix) {
  const author = login(pr.author);
  const isMaintainer = (entry) => login(entry.author) !== author && maintainers.has(login(entry.author));
  const byAuthor = (entry) => login(entry.author) === author;
  const contributorTimes = [pr.createdAt,
    ...(pr.commits || []).filter((c) => (c.authors || []).some((a) => login(a) === author) || !(c.authors || []).length).map((c) => c.committedDate),
    ...(pr.comments || []).filter(byAuthor).map((c) => c.createdAt),
    ...(pr.reviews || []).filter(byAuthor).map((r) => r.submittedAt)];
  const maintainerTimes = [...(pr.comments || []).filter(isMaintainer).map((c) => c.createdAt),
    ...(pr.reviews || []).filter(isMaintainer).map((r) => r.submittedAt)];
  const lastContributor = latest(contributorTimes);
  const lastMaintainer = latest(maintainerTimes);
  const { reviewState, waitingOn, since } = reviewDecision(pr.reviews || [], isMaintainer, lastContributor, lastMaintainer);
  const checks = checkCounts(pr.statusCheckRollup);
  const labels = labelNames(pr);
  return row('pr', {
    number: pr.number,
    title: pr.title,
    url: urlFor(pr.url, repoPrefix),
    author,
    createdAt: isoOrNull(pr.createdAt),
    waitingOn,
    reviewState,
    waitingSince: since === null ? null : iso(since),
    waitingHours: since === null ? null : hoursBetween(since, now),
    lastContributorUpdate: lastContributor === null ? null : iso(lastContributor),
    lastMaintainerReply: lastMaintainer === null ? null : iso(lastMaintainer),
    checksPassed: checks.passed,
    checksFailed: checks.failed,
    checksPending: checks.pending,
    checksSkipped: checks.skipped,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    labels: labels.join(', '),
    urgent: labels.some((name) => URGENT_LABELS.test(name)),
  }, PR_FIELDS);
}

export function issueRow(issue, maintainers, now, repoPrefix) {
  const author = login(issue.author);
  const comments = issue.comments || [];
  const fromMaintainer = (c) => login(c.author) !== author && maintainers.has(login(c.author));
  const firstReply = earliest(comments.filter(fromMaintainer).map((c) => c.createdAt));
  const lastMaintainer = latest(comments.filter(fromMaintainer).map((c) => c.createdAt));
  const lastOther = latest([issue.createdAt, ...comments.filter((c) => !fromMaintainer(c)).map((c) => c.createdAt)]);
  let waitingOn;
  let since;
  if (maintainers.has(author)) {
    waitingOn = 'none';
    since = null;
  } else if (firstReply === null) {
    waitingOn = 'maintainer';
    since = Date.parse(issue.createdAt);
  } else if (lastOther > lastMaintainer) {
    waitingOn = 'maintainer';
    // The oldest unanswered update after the latest maintainer reply.
    since = earliest(comments.filter((c) => !fromMaintainer(c) && Date.parse(c.createdAt) > lastMaintainer).map((c) => c.createdAt)) ?? lastOther;
  } else {
    waitingOn = 'reporter';
    since = lastMaintainer;
  }
  const labels = labelNames(issue);
  const reactions = (issue.reactionGroups || []).reduce((sum, group) => sum + (Number(group?.users?.totalCount) || 0), 0);
  return row('issue', {
    number: issue.number,
    title: issue.title,
    url: urlFor(issue.url, repoPrefix),
    author,
    createdAt: isoOrNull(issue.createdAt),
    lastUpdate: isoOrNull(issue.updatedAt),
    firstMaintainerReply: firstReply === null ? null : iso(firstReply),
    waitingOn,
    waitingSince: since === null || Number.isNaN(since) ? null : iso(since),
    waitingHours: since === null || Number.isNaN(since) ? null : hoursBetween(since, now),
    labels: labels.join(', '),
    reactions,
    isBug: labels.some((name) => /^(bug|type:\s*bug|kind\/bug)$/i.test(name)),
    urgent: labels.some((name) => URGENT_LABELS.test(name)),
  }, ISSUE_FIELDS);
}

function urlFor(value, repoPrefix) {
  const url = safeUrl(value, ['github.com']);
  return url && url.toLowerCase().startsWith(repoPrefix.toLowerCase()) ? url : null;
}

// gh pr list requests 100 PRs × 100 commits × 100 authors, exceeding
// GitHub's GraphQL node limit even if very few commits have co-authors.
const PULLS = `query DashboardPulls($owner:String!, $name:String!, $first:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:$first, after:$after, orderBy:{field:CREATED_AT,direction:DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url author { login } isDraft createdAt additions deletions changedFiles
        labels(first:100) { nodes { name } }
        comments(last:100) { nodes { author { login } authorAssociation createdAt } }
        reviews(last:100) { nodes { author { login } authorAssociation submittedAt state } }
        commits(last:100) { nodes { commit { committedDate authors(first:100) { nodes { user { login } } } } } }
        head: commits(last:1) { nodes { commit { statusCheckRollup { contexts(first:100) {
          nodes { __typename ... on CheckRun { conclusion status } ... on StatusContext { state } }
        } } } } }
      }
    }
  }
}`;

async function openPulls(owner, name, limit) {
  const pulls = new Map();
  let after;
  while (pulls.size < limit) {
    const result = await runJson('gh', ['api', 'graphql', '-f', 'query=' + PULLS,
      '-f', 'owner=' + owner, '-f', 'name=' + name, '-F', 'first=' + Math.min(25, limit - pulls.size),
      ...(after ? ['-f', 'after=' + after] : [])]);
    const page = result.data?.repository?.pullRequests;
    if (result.errors?.length || !Array.isArray(page?.nodes)) throw new Error('Missing PR list');
    const before = pulls.size;
    for (const pr of page.nodes) {
      pulls.set(pr.number, {
        ...pr, labels: pr.labels?.nodes, comments: pr.comments.nodes, reviews: pr.reviews.nodes,
        commits: pr.commits.nodes.map(({ commit }) => ({
          committedDate: commit.committedDate, authors: commit.authors.nodes.map(a => a.user).filter(Boolean),
        })),
        statusCheckRollup: pr.head.nodes[0]?.commit.statusCheckRollup?.contexts.nodes,
      });
    }
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor || pulls.size === before) break;
    after = page.pageInfo.endCursor;
  }
  return [...pulls.values()];
}

async function collect(options) {
  const repo = options.repo;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('--repo must look like owner/name');
  const [owner, name] = repo.split('/');
  const now = nowFrom(options.now);
  const days = integerOption(options.days, 'days', { max: 365 });
  const prLimit = integerOption(options['pr-limit'], 'pr-limit');
  const issueLimit = integerOption(options['issue-limit'], 'issue-limit');
  const eventLimit = integerOption(options['event-limit'], 'event-limit');
  const windowStart = now - days * 86400000;
  const since = iso(windowStart).slice(0, 10);
  const repoPrefix = `https://github.com/${repo}/`;

  // Required: authoritative open totals. Without them the report is not written.
  const totals = await runJson('gh', ['api', 'graphql',
    '-f', 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issues(states:OPEN){totalCount} pullRequests(states:OPEN){totalCount}}}',
    '-F', `owner=${owner}`, '-F', `name=${name}`]);
  const repository = totals?.data?.repository;
  const openIssues = repository?.issues?.totalCount;
  const openPrs = repository?.pullRequests?.totalCount;
  if (!Number.isInteger(openIssues) || !Number.isInteger(openPrs)) throw new Error('gh did not return repository totals');

  const gaps = [];
  async function part(label, args) {
    try {
      const value = await runJson('gh', args);
      if (!Array.isArray(value)) throw new Error('not a list');
      return value;
    } catch {
      gaps.push(label);
      return null;
    }
  }

  const [prs, issues, issuesOpened, issuesClosed, prsOpened, prsMerged] = await Promise.all([
    openPulls(owner, name, prLimit).catch(error => {
      console.error('Could not read open PRs:', error.message);
      gaps.push('open_prs');
      return null;
    }),
    part('open_issues', ['issue', 'list', '--repo', repo, '--state', 'open', '--limit', String(issueLimit), '--json',
      'number,title,url,author,createdAt,updatedAt,labels,comments,reactionGroups']),
    part('issue_opened', ['issue', 'list', '--repo', repo, '--state', 'all', '--search', `created:>=${since}`, '--limit', String(eventLimit), '--json', 'number,createdAt']),
    part('issue_closed', ['issue', 'list', '--repo', repo, '--state', 'closed', '--search', `closed:>=${since}`, '--limit', String(eventLimit), '--json', 'number,closedAt']),
    part('pr_opened', ['pr', 'list', '--repo', repo, '--state', 'all', '--search', `created:>=${since}`, '--limit', String(eventLimit), '--json', 'number,createdAt']),
    part('pr_merged', ['pr', 'list', '--repo', repo, '--state', 'merged', '--search', `merged:>=${since}`, '--limit', String(eventLimit), '--json', 'number,mergedAt']),
  ]);

  const maintainers = maintainersFrom([...(prs || []), ...(issues || [])], options.maintainer);
  const rows = [
    row('source', { target: `github.com/${repo}` }, ['target']),
    row('window', { start: iso(windowStart), days }, ['start', 'days']),
  ];
  let complete = true;
  const total = (metric, value, isComplete) => {
    if (!isComplete) complete = false;
    rows.push(row('total', { metric, value, complete: isComplete }, ['metric', 'value', 'complete']));
  };
  total('open_issues', openIssues, true);
  total('open_prs', openPrs, true);

  const prRows = [];
  if (prs) {
    // Complete only when the list covered every open PR GitHub counts. A short
    // list below the limit is still short: never assume the rest are absent.
    const prsComplete = prs.length >= openPrs;
    const ready = prs.filter((pr) => !pr.isDraft);
    for (const pr of ready) prRows.push(prRow(pr, maintainers, now, repoPrefix));
    total('draft_prs', prs.length - ready.length, prsComplete);
    total('awaiting_review', prRows.filter((r) => r.reviewState === 'awaiting_review').length, prsComplete);
    total('approved_unmerged', prRows.filter((r) => r.reviewState === 'approved').length, prsComplete);
  }
  const issueRows = [];
  if (issues) {
    const issuesComplete = issues.length >= openIssues;
    for (const issue of issues) issueRows.push(issueRow(issue, maintainers, now, repoPrefix));
    total('unanswered_reports', issueRows.filter((r) => r.waitingOn === 'maintainer' && r.firstMaintainerReply === null).length, issuesComplete);
  }
  rows.push(...prRows, ...issueRows);

  const eventSets = [
    ['issue_opened', issuesOpened, 'createdAt'],
    ['issue_closed', issuesClosed, 'closedAt'],
    ['pr_opened', prsOpened, 'createdAt'],
    ['pr_merged', prsMerged, 'mergedAt'],
  ];
  // Each series that was read gets a coverage row: the start of the interval
  // its events cover, whether the list was complete, and how many event rows
  // it contributed. A reader can then tell "no events" from "not read",
  // "capped" or "fields not shared". A capped list stops at the limit: lists
  // searched by creation come newest first, so they cover from the oldest
  // item returned; closed and merged lists are not ordered by that time, so
  // their covered interval is unknown (start null).
  for (const [type, list, field] of eventSets) {
    if (!list) continue;
    const capped = list.length >= eventLimit;
    if (capped) complete = false;
    let included = 0;
    for (const item of list) {
      const at = isoOrNull(item[field]);
      if (at && Date.parse(at) >= windowStart && Date.parse(at) <= now) {
        rows.push(row('event', { type, number: item.number, at }, ['type', 'number', 'at']));
        included++;
      }
    }
    let start = iso(windowStart);
    if (capped) {
      const oldest = field === 'createdAt' ? earliest(list.map((item) => item.createdAt)) : null;
      start = oldest === null ? null : iso(Math.max(oldest, windowStart));
    }
    rows.push(row('coverage', { series: type, start, complete: !capped, count: included }, ['series', 'start', 'complete', 'count']));
  }
  if (gaps.length) complete = false;
  for (const gap of gaps) rows.push(row('gap', { part: gap }, ['part']));
  return buildReport({ sourceTime: iso(now), complete, rows });
}

if (isMain(import.meta.url)) main(SPEC, collect, USAGE);
