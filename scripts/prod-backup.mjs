#!/usr/bin/env node
/**
 * 单实例生产环境备份脚本（跨平台 Node ESM）：
 * 1. PostgreSQL：pg_dump -Fc 导出完整数据库快照（postgres.dump）
 * 2. 本地上传持久卷：打包 widget-server 容器内 /app/uploads（uploads.tar.gz）
 * 3. 生成 manifest.json（记录时间、大小与 SHA-256 校验和）
 *
 * 用法：
 *   node scripts/prod-backup.mjs [--env-file .env.prod] [--compose docker/docker-compose.prod.yml] [--out backups/custom]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

function parseArgs(argv) {
  const args = {
    envFile: '.env.prod',
    composeFile: 'docker/docker-compose.prod.yml',
    outDir: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--env-file' && argv[i + 1]) args.envFile = argv[++i];
    else if (k === '--compose' && argv[i + 1]) args.composeFile = argv[++i];
    else if (k === '--out' && argv[i + 1]) args.outDir = argv[++i];
  }
  return args;
}

function readEnvFile(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function runToFile(cmd, cmdArgs, outputPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = fs.createWriteStream(outputPath);
    let stderr = '';
    child.stdout.pipe(out);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      out.end(() => {
        if (code === 0) resolve();
        else reject(new Error(`命令退出码 ${code}: ${cmd} ${cmdArgs.join(' ')}\n${stderr}`));
      });
    });
  });
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = readEnvFile(args.envFile);
  const pgUser = env.POSTGRES_USER || 'postgres';
  const pgDb = env.POSTGRES_DB || 'digital_twin';

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(args.outDir || path.join('backups', `prod-${stamp}`));
  fs.mkdirSync(outDir, { recursive: true });

  const baseComposeArgs = ['compose', '-f', args.composeFile, '--env-file', args.envFile];
  const pgDumpPath = path.join(outDir, 'postgres.dump');
  const uploadsTarPath = path.join(outDir, 'uploads.tar.gz');

  console.log(`[backup] 输出目录：${outDir}`);
  console.log(`[backup] 1/2 导出 PostgreSQL (${pgDb})...`);
  await runToFile(
    'docker',
    [...baseComposeArgs, 'exec', '-T', 'postgres', 'pg_dump', '-U', pgUser, '-d', pgDb, '-Fc'],
    pgDumpPath,
  );

  console.log('[backup] 2/2 打包上传持久卷 (/app/uploads)...');
  await runToFile(
    'docker',
    [
      ...baseComposeArgs,
      'exec',
      '-T',
      'widget-server',
      'tar',
      '-czf',
      '-',
      '-C',
      '/app/uploads',
      '.',
    ],
    uploadsTarPath,
  );

  const manifest = {
    createdAt: new Date().toISOString(),
    composeFile: args.composeFile,
    database: pgDb,
    files: {
      'postgres.dump': {
        size: fs.statSync(pgDumpPath).size,
        sha256: sha256File(pgDumpPath),
      },
      'uploads.tar.gz': {
        size: fs.statSync(uploadsTarPath).size,
        sha256: sha256File(uploadsTarPath),
      },
    },
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log('[backup] 备份完成：', JSON.stringify(manifest, null, 2));
}

main().catch((err) => {
  console.error('[backup] 失败：', err instanceof Error ? err.message : err);
  process.exit(1);
});
