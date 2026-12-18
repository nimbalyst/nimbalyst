// Stand-in for `gh`, `nim` and `npm` in collector tests.
//
// Each invocation maps its arguments to a fixture name, appends the arguments
// to FAKE_LOG (one JSON array per line) and prints
// `${FAKE_FIXTURES}/<tool>/<name>[.<FAKE_VARIANT>].json`. FAKE_FAIL names
// fixtures that should fail the way a real CLI does: a message on stderr and
// exit status 1. Nothing here opens a socket.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function has(args, flag, value) {
  const i = args.indexOf(flag);
  return i >= 0 && (value === undefined || String(args[i + 1]).startsWith(value));
}

function route(tool, args) {
  if (tool === 'gh') {
    const [noun, verb] = args;
    if (noun === 'api' && verb === 'graphql') return args.some(a => a.includes('DashboardPulls')) ? 'pr-open' : 'totals';
    if (noun === 'pr' && verb === 'list') {
      if (has(args, '--search', 'merged:')) return 'pr-merged';
      if (has(args, '--search', 'created:')) return 'pr-created';
      return 'pr-open';
    }
    if (noun === 'issue' && verb === 'list') {
      if (has(args, '--search', 'closed:')) return 'issue-closed';
      if (has(args, '--search', 'created:')) return 'issue-created';
      return 'issue-open';
    }
    if (noun === 'run' && verb === 'list') return 'run-list';
  }
  if (tool === 'nim') {
    const [noun, verb] = args;
    if (noun === 'tracker' && verb === 'ready') return 'tracker-ready';
    if (noun === 'tracker' && verb === 'list') return 'tracker-list';
  }
  if (tool === 'npm') {
    const [verb, pkg] = args;
    if (verb === 'view' && pkg) return 'view-' + pkg.replace(/^@/, '').replace(/\//g, '__');
  }
  return null;
}

export function runFake(tool) {
  const args = process.argv.slice(2);
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify([tool, ...args]) + '\n');
  const name = route(tool, args);
  const fail = (process.env.FAKE_FAIL || '').split(',').filter(Boolean);
  if (!name || fail.includes(name)) {
    process.stderr.write(`${tool}: simulated failure for ${name ?? args.join(' ')}\n`);
    process.exit(1);
  }
  const dir = join(process.env.FAKE_FIXTURES || '', tool);
  const variant = process.env.FAKE_VARIANT ? join(dir, `${name}.${process.env.FAKE_VARIANT}.json`) : null;
  const file = variant && existsSync(variant) ? variant : join(dir, `${name}.json`);
  if (!existsSync(file)) {
    process.stderr.write(`${tool}: no fixture ${name}\n`);
    process.exit(1);
  }
  // Like the real CLIs, a list never returns more than --limit items.
  const text = readFileSync(file, 'utf8');
  const limitAt = args.indexOf('--limit');
  const value = JSON.parse(text);
  if (name === 'pr-open' && args[0] === 'api') {
    const arg = key => args.find(a => a.startsWith(key + '='))?.split('=')[1];
    const start = Number(arg('after') || 0);
    const limit = Math.min(Number(arg('first')), 2);
    const nodes = value.slice(start, start + limit).map(pr => ({
      ...pr, labels: { nodes: pr.labels }, comments: { nodes: pr.comments }, reviews: { nodes: pr.reviews },
      commits: { nodes: (pr.commits || []).map(c => ({ commit: {
        committedDate: c.committedDate, authors: { nodes: c.authors.map(user => ({ user })) },
      } })) },
      head: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: pr.statusCheckRollup } } } }] },
    }));
    const end = start + nodes.length;
    const pageInfo = { hasNextPage: end < value.length, endCursor: String(end) };
    process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: { nodes, pageInfo } } } }));
    return;
  }
  if (limitAt >= 0 && Array.isArray(value)) {
    process.stdout.write(JSON.stringify(value.slice(0, Number(args[limitAt + 1]))));
    return;
  }
  process.stdout.write(text);
}
