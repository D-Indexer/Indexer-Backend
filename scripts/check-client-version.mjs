// The client is versioned with the API. Fails when package.json, the client's
// package.json and the release tag (first argument, e.g. v1.2.0) disagree.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const version = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')).version;

const api = version('../package.json');
const client = version('../packages/client/package.json');
const tag = process.argv[2]?.replace(/^v/, '');

if (client !== api || (tag !== undefined && tag !== api)) {
  process.stderr.write(`Version mismatch: API ${api}, client ${client}${tag ? `, tag ${tag}` : ''}\n`);
  process.exit(1);
}
