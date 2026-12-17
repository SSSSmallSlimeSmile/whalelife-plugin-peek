/*
 * 打包 peek 的 .wlpkg.gz。
 *
 * 格式与宿主 tools/build-community-package.mjs 一致：
 *   gzip( headerJSON + "\n" + 按 header.files 顺序拼接的文件内容 )
 *   header = { format: 1, files: [{ path, size, sha256 }] }
 *
 * 文件清单取 git ls-files（只收被跟踪的文件）——插件目录里堆着一堆没跟踪的
 * 运行产物（.tmp / shots / *.bak-* / __pycache__ / config.json.wrongplace-bak），
 * 按目录扫会把它们一起打进包。
 *
 * 用法：node scripts/package.mjs <输出目录>
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = root;

import { execFileSync } from 'node:child_process';

const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString('utf8').split('\0').filter(Boolean);
// 跟其他插件一致：隐藏文件不进包（.gitignore / .gitattributes），脚本自己也不进包
const paths = listed.filter((rel) => !rel.startsWith('scripts/') && !rel.split('/').some((part) => part.startsWith('.'))).sort();
if (!paths.includes('plugin.yaml') || !paths.includes('index.ts')) throw Error('仓库里缺少清单或入口（git ls-files 没列出）');

function digest(path) {
  return new Promise((ok, bad) => {
    const hash = createHash('sha256');
    createReadStream(path).on('error', bad).on('data', c => hash.update(c)).on('end', () => ok(hash.digest('hex')));
  });
}

const manifest = readFileSync(join(source, 'plugin.yaml'), 'utf8');
const idMatch = manifest.match(/^id:\s*(\S+)\s*$/m);
const versionMatch = manifest.match(/^version:\s*(\S+)\s*$/m);
if (!idMatch || !versionMatch) throw Error('plugin.yaml 缺少 id 或 version');
if (!statSync(join(source, 'index.ts'), { throwIfNoEntry: false })) throw Error('目录缺少 index.ts');

const files = [];
for (const path of paths) {
  const full = join(source, path);
  if (realpathSync(full) !== resolve(full)) throw Error('目录里有链接：' + path);
  if (!lstatSync(full).isFile()) throw Error('不是普通文件：' + path);
  files.push({ path, size: lstatSync(full).size, sha256: await digest(full) });
}

const header = Buffer.from(JSON.stringify({ format: 1, files }));

const output = resolve(process.argv[2] ?? join(root, '..', 'release'));
if (!isAbsolute(output)) throw Error('输出目录必须是绝对路径');
mkdirSync(output, { recursive: true });
const filename = idMatch[1] + '-' + versionMatch[1] + '.wlpkg.gz';
const asset = join(output, filename);
const temp = asset + '.partial-' + process.pid;
if (resolve(asset).startsWith(resolve(source) + sep)) throw Error('输出目录不能放在源目录里');

async function* payload() {
  yield header;
  yield Buffer.from('\n');
  for (const file of files) {
    const hash = createHash('sha256');
    let tail = '';
    for await (const chunk of createReadStream(join(source, file.path))) {
      const text = tail + chunk.toString('latin1');
      if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(text)) throw Error('文件内含私钥标记：' + file.path);
      tail = text.slice(-96);
      hash.update(chunk);
      yield chunk;
    }
    if (hash.digest('hex') !== file.sha256) throw Error('打包期间文件已变更：' + file.path);
  }
}

try {
  await pipeline(Readable.from(payload()), createGzip({ level: 9 }), createWriteStream(temp, { flags: 'wx' }));
  const sizeBytes = lstatSync(temp).size;
  const sha256 = await digest(temp);
  try { linkSync(temp, asset); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  console.log(JSON.stringify({ id: idMatch[1], version: versionMatch[1], filename, sizeBytes, sha256, fileCount: files.length, files: files.map(f => f.path) }, null, 2));
} finally {
  try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
