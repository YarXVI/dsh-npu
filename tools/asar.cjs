const fs = require('fs');
const ASAR = process.env.DSH_ASAR || 'D:\\DeepSeek\\resources\\app.asar';
const fd = fs.openSync(ASAR, 'r');
const sz = Buffer.alloc(16); fs.readSync(fd, sz, 0, 16, 0);
const headerSize = sz.readUInt32LE(4);
const hb = Buffer.alloc(headerSize); fs.readSync(fd, hb, 0, headerSize, 8);
const strLen = hb.readUInt32LE(4);
const json = JSON.parse(hb.toString('utf8', 8, 8 + strLen));
const dataStart = 8 + headerSize;
function lookup(pth) {
  let node = json;
  for (const part of pth.split('/').filter(Boolean)) {
    if (!node.files || !node.files[part]) return null;
    node = node.files[part];
  }
  return node;
}
const mode = process.argv[2];
const a = process.argv[3];
const b = process.argv[4];
if (mode === 'list') {
  const re = new RegExp(a || '.', 'i');
  const out = [];
  (function walk(n, pre) { for (const [k, v] of Object.entries(n.files || {})) { const f = pre + '/' + k; if (v.files) walk(v, f); else out.push(f); } })(json, '');
  const hit = out.filter((s) => re.test(s));
  console.log(hit.slice(0, Number(b) || 80).join('\n'));
  console.log('-- total', hit.length);
} else if (mode === 'read') {
  const n = lookup(a);
  if (!n || n.files) { console.error('not found: ' + a); process.exit(1); }
  const buf = Buffer.alloc(n.size);
  fs.readSync(fd, buf, 0, n.size, dataStart + Number(n.offset));
  process.stdout.write(buf);
} else {
  console.error('usage: node asar.cjs list <regex> [n] | read <path>');
  process.exit(2);
}
