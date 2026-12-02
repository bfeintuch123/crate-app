'use strict';

// Bootstrap by file count; replace only after collecting per-file timing data.
// Each lane independently verifies the complete tracked suite and both shards.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function fail(message) { throw new Error(message); }
function digest(files) {
  return crypto.createHash('sha256').update(files.join('\n') + '\n').digest('hex');
}
function main() {
  const [lane, output, ...extra] = process.argv.slice(2);
  if (!['control', 'shard-1', 'shard-2'].includes(lane) || !output || extra.length) fail('expected lane and output path');
  const local = fs.readdirSync('tests').filter(name => !name.startsWith('.') && name.endsWith('.test.js')).sort();
  if (!local.length || local.some(name => !/^[A-Za-z0-9._-]+\.test\.js$/.test(name) || !fs.lstatSync(`tests/${name}`).isFile())) fail('empty or unsafe test inventory');
  const files = local.map(name => `tests/${name}`);
  const git = spawnSync('git', ['ls-files', '-z', '--', 'tests/*.test.js'], { encoding: 'utf8' });
  if (git.error || git.status !== 0) fail('cannot enumerate tracked files');
  const tracked = git.stdout.split('\0').filter(Boolean).filter(name => /^tests\/[^/]+\.test\.js$/.test(name)).sort();
  if (JSON.stringify(files) !== JSON.stringify(tracked)) fail('working inventory differs from tracked test files');
  const shards = [files.filter((_, i) => i % 2 === 0), files.filter((_, i) => i % 2 === 1)];
  if (shards.some(part => !part.length) || new Set(shards.flat()).size !== files.length || JSON.stringify(shards.flat().sort()) !== JSON.stringify(files)) fail('incomplete or overlapping shards');
  const selected = lane === 'control' ? files : shards[lane === 'shard-1' ? 0 : 1];
  fs.writeFileSync(output, selected.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`inventory total=${files.length} sha256=${digest(files)} shard1=${shards[0].length}:${digest(shards[0])} shard2=${shards[1].length}:${digest(shards[1])}`);
  console.log(`lane=${lane} files=${selected.length} sha256=${digest(selected)}`);
  for (const file of selected) console.log(file);
}
try { main(); } catch (error) { console.error(`benchmark inventory: ${error.message}`); process.exitCode = 1; }
