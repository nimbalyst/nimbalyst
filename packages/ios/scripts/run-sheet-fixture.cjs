// Local-only encrypted project-sync fixture for the run sheet Overview UI test: serves one
// run sheet and records the pushes it receives (GET / returns { requests, pushes, sheet }).
// Run from the repository root: node packages/ios/scripts/run-sheet-fixture.cjs (prints its port).
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const key = crypto.pbkdf2Sync('test-seed', 'nimbalyst:test-user', 100_000, 32, 'sha256');
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  return [Buffer.concat([cipher.update(text), cipher.final(), cipher.getAuthTag()]).toString('base64'), iv.toString('base64')];
}
function decrypt(b64, ivB64) {
  const data = Buffer.from(b64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
}
const SHEET = [
  '---',
  'runSheet:',
  '  tracker: NIM-1',
  '  allowed: [Commit own files by path]',
  '---',
  '# Effort 1: fixture',
  '',
  'Check that a run sheet renders and can be answered from the phone.',
  '',
  '## Plan',
  '',
  '```steps',
  'stages: [built, reviewed, gated, committed]',
  'items:',
  '  - { id: 1, title: Runtime blocks, owner: this, stage: committed }',
  '  - id: 2',
  '    title: Phone overview',
  '    stage: built',
  '    steps:',
  '      - { title: Bundles, done: true }',
  '      - { title: Answer-only mode }',
  '```',
  '',
  '## Review',
  '',
  '```findings',
  'items:',
  '  - { id: R1, round: 1, step: 2, severity: blocker, state: open, text: A failed push must not be lost silently }',
  '  - { id: R2, round: 1, severity: nit, state: closed, by: user, text: Wording of the menu entry }',
  '```',
  '',
  '## Ship state',
  '',
  '```ship',
  'repos:',
  '  - repo: main-app',
  '    gate: { result: green, at: "2026-12-15T19:58", summary: "175 files" }',
  '    commit: "34015fe"',
  '    deploy: n/a',
  '```',
  '',
  '## Questions and decisions',
  '',
  '```decision',
  'id: deploy-scope',
  'ask: Deploy both fixes?',
  'description: Blocks step 2.',
  'options: [Deploy both, Hold the deploy]',
  '```',
  '',
  '```decision',
  'id: release-notes',
  'ask: Publish the release notes?',
  'options: [Publish now, Wait for review]',
  '```',
  '',
].join('\n');
const relativePath = 'nimbalyst-local/orchestration/fixture-coordinator.md';
const syncId = crypto.createHash('sha256').update(relativePath).digest('hex');
const [encryptedContent, contentIv] = encrypt(SHEET);
const [encryptedPath, pathIv] = encrypt(relativePath);
const [encryptedTitle, titleIv] = encrypt('fixture-coordinator');
const file = { syncId, encryptedContent, contentIv, encryptedPath, pathIv, encryptedTitle, titleIv, contentHash: crypto.createHash('sha256').update(SHEET).digest('hex'), lastModifiedAt: 1, hasYjs: false };
const requests = [];
const pushes = [];
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ requests, pushes, sheet: SHEET }));
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const message = JSON.parse(raw);
    if (message.type === 'projectSyncRequest') {
      requests.push({ count: message.files.length });
      const cached = new Set(message.files.map((f) => f.syncId));
      ws.send(JSON.stringify({ type: 'projectSyncResponse', transferId: crypto.randomUUID(), batchIndex: 0, isLastBatch: true, updatedFiles: [], newFiles: cached.has(syncId) ? [] : [file], yjsUpdates: [], needFromClient: [], deletedSyncIds: [] }));
    } else if (message.type === 'fileContentPush') {
      const entry = { syncId: message.syncId, path: decrypt(message.encryptedPath, message.pathIv), content: decrypt(message.encryptedContent, message.contentIv), at: new Date().toISOString() };
      pushes.push(entry);
      console.error(`push ${entry.path} (${entry.content.length} chars)`);
    }
  });
});
server.listen(Number(process.env.NIMBALYST_FIXTURE_PORT || 0), '127.0.0.1', () => console.log(server.address().port));
