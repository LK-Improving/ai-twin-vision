/**
 * tsc / vue-tsc 的声明仍使用无后缀相对路径。NodeNext 需要 .js，
 * 并需要把 .vue 写成 .vue.js，才能对应已生成的 .vue.d.ts。
 * 只改 dist 声明，不改运行时代码。
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? 'dist');
const specifier = /((?:^|[^\w])(?:from|import)\s+)(['"])(\.[^'"]+)\2/g;

function rewriteSpecifier(spec) {
  if (spec.endsWith('.vue')) return `${spec}.js`;
  if (path.posix.extname(spec)) return spec;
  return `${spec}.js`;
}

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.name.endsWith('.d.ts')) files.push(full);
  }
  return files;
}

for (const file of await walk(root)) {
  const source = await readFile(file, 'utf8');
  const next = source.replace(specifier, (all, prefix, quote, spec, offset) => {
    const lineStart = source.lastIndexOf('\n', offset) + 1;
    const linePrefix = source.slice(lineStart, offset);
    if (linePrefix.includes('//') || linePrefix.trimStart().startsWith('*')) return all;
    const rewritten = rewriteSpecifier(spec);
    return rewritten === spec ? all : `${prefix}${quote}${rewritten}${quote}`;
  });
  if (next !== source) await writeFile(file, next);
}
