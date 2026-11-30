// Builds dist/ from public/: scripts and the stylesheet get content-hashed
// names under /assets/ so browsers can cache them for good. No dependencies.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const SRC = 'public';
const OUT = 'dist';
const hash = (t) => createHash('sha256').update(t).digest('hex').slice(0, 10);
const read = (f) => readFileSync(path.join(SRC, f), 'utf8');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(path.join(OUT, 'assets'), { recursive: true });

const names = {};
const emit = (file, t) => {
  const ext = path.extname(file);
  names[file] = `${path.basename(file, ext)}.${hash(t)}${ext}`;
  writeFileSync(path.join(OUT, 'assets', names[file]), t);
};
emit('split.js', read('split.js'));
emit('app.js', read('app.js').replace(/(['"])\.\/split\.js\1/, `'./${names['split.js']}'`));
emit('styles.css', read('styles.css'));

let html = read('index.html');
for (const f of Object.keys(names)) {
  if (!html.includes(`"/${f}"`)) throw new Error(`index.html doesn't reference /${f}`);
  html = html.replaceAll(`"/${f}"`, `"/assets/${names[f]}"`);
}
writeFileSync(path.join(OUT, 'index.html'), html);
writeFileSync(path.join(OUT, '_headers'), `${read('_headers').trim()}

/assets/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
`);
console.log(`built ${OUT}/: ${Object.values(names).join(', ')}`);
