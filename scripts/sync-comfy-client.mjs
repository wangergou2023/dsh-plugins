import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length !== 1 || !['--check', '--write'].includes(args[0])) {
  console.error('Usage: node scripts/sync-comfy-client.mjs --check|--write');
  process.exit(2);
}

const plugins = new URL('../plugins/', import.meta.url);
const source = readFileSync(new URL('../shared/comfy.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const generated = '// Generated from shared/comfy.mjs. Run node scripts/sync-comfy-client.mjs --write.\n' + source;

for (const entry of readdirSync(plugins, { withFileTypes: true })) {
  if (!entry.isDirectory() || !entry.name.startsWith('dsh-comfyui-')) continue;
  const name = `${entry.name}/lib/comfy.js`;
  const file = new URL(name, plugins);
  if (args[0] === '--write') {
    writeFileSync(file, generated);
  } else {
    let actual;
    try { actual = readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (actual !== generated) {
      console.error(`Out of sync: plugins/${name}`);
      process.exitCode = 1;
    }
  }
}
