import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpProject, cleanup, join, fakeClaude, fakeClaudeShim, setFakeExit, REPO } from './helpers.mjs';
import { runJob, validateSpec, mcpProblem } from '../lib/run.mjs';
import * as circuit from '../lib/circuit.mjs';

// Local loopback is always reachable, so the network gate passes instantly in tests.
const net = { host: '127.0.0.1', port: 0, tries: 1, waitMs: 1, connectMs: 500 };
const withServer = async (fn) => {
  const { createServer } = await import('node:net');
  const srv = createServer(() => { }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.close(); }
};

test('full harness: fake claude exit 0 → END exit=0, no failure marker', async () => {
  const dir = tmpProject('run-ok');
  process.env.NIGHTSHIFT_CLAUDE_BIN = fakeClaude(dir);
  try {
    await withServer(async port => {
      writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ net: { ...net, port }, jobs: { daily: { prompt: 'prompts/job.md', model: 'sonnet', maxTurns: 5 } } }));
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['add', 'nightshift.config.json'], { cwd: dir }); execFileSync('git', ['commit', '-q', '-m', 'cfg'], { cwd: dir });
      const exit = await runJob(dir, 'daily');
      assert.equal(exit, 0);
      const log = readFileSync(join(dir, '.nightshift', 'log.txt'), 'utf8');
      assert.match(log, /daily START/); assert.match(log, /daily END exit=0/);
      assert.match(readFileSync(join(dir, '.nightshift', 'agent.log'), 'utf8'), /fake claude ran with -p/, 'agent output goes to agent.log');
      assert.doesNotMatch(log, /fake claude ran/, 'and never into the harness log');
      assert.equal(circuit.report(dir).length, 0);
    });
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
});

test('jobs.<job>.cwd runs claude elsewhere while state stays at the root', async () => {
  const dir = tmpProject('run-cwd');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'elsewhere'));
  writeFileSync(join(dir, 'fake-cwd.mjs'), "console.log('cwd=' + process.cwd()); process.exit(0);");
  process.env.NIGHTSHIFT_CLAUDE_BIN = join(dir, 'fake-cwd.mjs');
  try {
    await withServer(async port => {
      writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ net: { ...net, port }, jobs: { j: { prompt: 'prompts/job.md', cwd: 'elsewhere' } } }));
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['add', 'nightshift.config.json'], { cwd: dir }); execFileSync('git', ['commit', '-q', '-m', 'cfg'], { cwd: dir });
      assert.equal(await runJob(dir, 'j'), 0);
      const log = readFileSync(join(dir, '.nightshift', 'agent.log'), 'utf8');
      assert.match(log, new RegExp('cwd=' + join(dir, 'elsewhere').replace(/[\\\\^$.*+?()[\]{}|]/g, '\\$&')));
      assert.ok(readFileSync(join(dir, '.nightshift', 'log.txt'), 'utf8').includes('j END exit=0'), 'state still written at the root');
    });
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
});

test('three failing runs open the circuit; the fourth is skipped without launching', async () => {
  const dir = tmpProject('run-fail');
  process.env.NIGHTSHIFT_CLAUDE_BIN = fakeClaude(dir);
  try {
    await withServer(async port => {
      writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ net: { ...net, port }, jobs: { j: { prompt: 'prompts/job.md' } } }));
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['add', 'nightshift.config.json'], { cwd: dir }); execFileSync('git', ['commit', '-q', '-m', 'cfg'], { cwd: dir });
      setFakeExit(dir, 1);
      for (let i = 0; i < 3; i++) assert.equal(await runJob(dir, 'j'), 1);
      assert.equal(circuit.check(dir, 'j').open, true);
      const before = readFileSync(join(dir, '.nightshift', 'agent.log'), 'utf8').match(/fake claude ran/g).length;
      assert.equal(await runJob(dir, 'j'), 0, 'skip is a clean exit, not a failure');
      const after = readFileSync(join(dir, '.nightshift', 'agent.log'), 'utf8').match(/fake claude ran/g).length;
      assert.equal(after, before, 'claude was not launched while the circuit is open');
      assert.match(readFileSync(join(dir, '.nightshift', 'failures.txt'), 'utf8'), /j FAILED exit=1/);
    });
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
});

test('PAUSE file stops everything; tamper gate stops everything', async () => {
  const dir = tmpProject('run-gates');
  process.env.NIGHTSHIFT_CLAUDE_BIN = fakeClaude(dir);
  try {
    await withServer(async port => {
      writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ net: { ...net, port }, jobs: { j: { prompt: 'prompts/job.md' } } }));
      const { execFileSync, } = await import('node:child_process');
      execFileSync('git', ['add', 'nightshift.config.json'], { cwd: dir }); execFileSync('git', ['commit', '-q', '-m', 'cfg'], { cwd: dir });
      const { mkdirSync, unlinkSync } = await import('node:fs');
      mkdirSync(join(dir, '.nightshift'), { recursive: true });
      writeFileSync(join(dir, '.nightshift', 'PAUSE'), '');
      assert.equal(await runJob(dir, 'j'), 0);
      assert.match(readFileSync(join(dir, '.nightshift', 'log.txt'), 'utf8'), /j SKIP paused/);
      unlinkSync(join(dir, '.nightshift', 'PAUSE'));
      writeFileSync(join(dir, 'CLAUDE.md'), '# tampered\n');
      assert.equal(await runJob(dir, 'j'), 1);
      assert.match(readFileSync(join(dir, '.nightshift', 'log.txt'), 'utf8'), /j ABORT preflight/);
      const { existsSync } = await import('node:fs');
      assert.equal(existsSync(join(dir, '.nightshift', 'agent.log')), false, 'never launched');
    });
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
});

// jobs.<job>.mcpConfig (8.12.2026): the file is passed as --mcp-config; a missing file stops the run before
// launch; a value with shell characters is refused by validation.
const commitCfg = async (dir, files) => {
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['add', ...files], { cwd: dir }); execFileSync('git', ['commit', '-q', '-m', 'cfg'], { cwd: dir });
};

// Each mcp test runs claude through both launch paths: a .mjs bin, and the Windows shim that goes through
// cmd.exe (INCIDENTS.md #5). The file sits in a directory with a space, under the protected .claude/.
const mcpArgReachesClaude = async (kind, bin) => {
  const dir = tmpProject(`run-mcp-${kind}`);
  process.env.NIGHTSHIFT_CLAUDE_BIN = bin(dir);
  try {
    await withServer(async port => {
      mkdirSync(join(dir, '.claude', 'a b'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'a b', 'mcp.json'), '{"mcpServers":{}}');
      writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ net: { ...net, port }, jobs: { daily: { prompt: 'prompts/job.md', mcpConfig: '.claude/a b/mcp.json' } } }));
      await commitCfg(dir, ['nightshift.config.json', '.claude/a b/mcp.json']);
      assert.equal(await runJob(dir, 'daily'), 0);
      // fake claude prints argv joined by spaces, then " | prompt=": the absolute path must arrive whole.
      assert.ok(readFileSync(join(dir, '.nightshift', 'agent.log'), 'utf8').includes(`--mcp-config ${join(dir, '.claude', 'a b', 'mcp.json')} | prompt=`));
    });
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
};

test('jobs.<job>.mcpConfig reaches claude as one absolute --mcp-config argument (.mjs bin)', () => mcpArgReachesClaude('script', fakeClaude));
test('jobs.<job>.mcpConfig reaches claude as one absolute --mcp-config argument (shell shim)', () => mcpArgReachesClaude('shim', fakeClaudeShim));

const neverLaunched = (dir) => {
  const agentLog = join(dir, '.nightshift', 'agent.log');
  return !existsSync(agentLog) || !/fake claude ran/.test(readFileSync(agentLog, 'utf8'));
};

test('a missing mcpConfig file aborts before the gates, with an alert, without launching claude', async () => {
  const dir = tmpProject('run-mcp-missing');
  process.env.NIGHTSHIFT_CLAUDE_BIN = fakeClaude(dir);
  try {
    writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ jobs: { daily: { prompt: 'prompts/job.md', mcpConfig: '.claude/nope.json' } } }));
    await commitCfg(dir, ['nightshift.config.json']);
    assert.equal(await runJob(dir, 'daily'), 1);
    assert.match(readFileSync(join(dir, '.nightshift', 'log.txt'), 'utf8'), /daily ABORT MCP CONFIG MISSING/);
    assert.match(readFileSync(join(dir, 'ALERTS.md'), 'utf8'), /MCP CONFIG MISSING/);
    assert.ok(neverLaunched(dir), 'never launched');
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
});

test('an mcpConfig outside the protected paths is refused: the tamper gate could not see it changed', async () => {
  const dir = tmpProject('run-mcp-unprotected');
  process.env.NIGHTSHIFT_CLAUDE_BIN = fakeClaude(dir);
  try {
    writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{}}');
    writeFileSync(join(dir, 'nightshift.config.json'), JSON.stringify({ jobs: { daily: { prompt: 'prompts/job.md', mcpConfig: 'mcp.json' } } }));
    await commitCfg(dir, ['nightshift.config.json', 'mcp.json']);
    assert.equal(await runJob(dir, 'daily'), 1);
    assert.match(readFileSync(join(dir, '.nightshift', 'log.txt'), 'utf8'), /daily ABORT mcpConfig must be under a protected path/);
    assert.ok(neverLaunched(dir), 'never launched');
  } finally { delete process.env.NIGHTSHIFT_CLAUDE_BIN; cleanup(dir); }
});

test('mcpProblem: outside the project, or a root with "%", is refused', () => {
  const cfg = { protected: ['.claude/', 'CLAUDE.md'] };
  const root = join(REPO, '.tmp-test', 'no-such-root');
  assert.match(mcpProblem(root, cfg, { mcpConfig: '../elsewhere/.claude/x.json' }), /must be inside the project/);
  assert.match(mcpProblem(join(REPO, 'a%PATH%b'), cfg, { mcpConfig: '.claude/x.json' }), /contains "%"/);
  assert.match(mcpProblem(root, cfg, { mcpConfig: 'CLAUDE.md.json' }), /under a protected path/, 'a file name is matched exactly, not as a prefix');
  assert.match(mcpProblem(root, cfg, { mcpConfig: '.claude/x.json' }), /MCP CONFIG MISSING/, 'covered, so only existence is left');
  assert.equal(mcpProblem(root, cfg, {}), null);
});

test('validateSpec refuses an mcpConfig a shell could interpret, and odd Windows path shapes', () => {
  const cfg = { claude: { permissionMode: 'acceptEdits' } };
  const ok = (v) => validateSpec({ prompt: 'p.md', mcpConfig: v }, cfg).length === 0;
  for (const good of ['C:/project/.claude/mcp/browser.json', 'C:\\x\\mcp.json', '.claude/mcp/browser.json', '..\\x\\mcp.json', 'a b/c.json']) {
    assert.equal(ok(good), true, good);
  }
  const bad = ['a&b.json', '%TEMP%.json', 'x.json & calc', 'x.js', '"q".json', 'a|b.json', 'a^b.json', 'a$b.json', 'a;b.json', 'a!b.json', "a'b.json", 'a`b.json', 'a\nb.json', 'x.json\n',
    '\\\\host\\share\\x.json', '//host/x.json', '/x.json', 'C:x.json', 'a:b.json', 'x.json:y.json', 'a'.repeat(256) + '.json', '', 42, null, ['x.json']];
  for (const v of bad) assert.equal(ok(v), false, JSON.stringify(v));
});
