#!/usr/bin/env node
/**
 * 单实例生产环境恢复脚本（跨平台 Node ESM）：
 * 1. 校验 manifest.json 中 postgres.dump 与 uploads.tar.gz 的 SHA-256
 * 2. 停止 widget-server，释放数据库连接
 * 3. 恢复 PostgreSQL 数据库（pg_restore --clean --if-exists）
 * 4. 恢复 /app/uploads 本地持久卷
 * 5. 重新启动 widget-server
 *
 * 用法：
 *   node scripts/prod-restore.mjs --from backups/prod-xxxx --yes [--env-file .env.prod] [--compose docker/docker-compose.prod.yml]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

function parseArgs(argv) {
  const args = {
    fromDir: '',
    envFile: '.env.prod',
    composeFile: 'docker/docker-compose.prod.yml',
    yes: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--from' && argv[i + 1]) args.fromDir = argv[++i];
    else if (k === '--env-file' && argv[i + 1]) args.envFile = argv[++i];
    else if (k === '--compose' && argv[i + 1]) args.composeFile = argv[++i];
    else if (k === '--yes') args.yes = true;
  }
  return args;
}

function readEnvFile(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  for (const line of fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runCmd(cmd, cmdArgs, inputFilePath = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, {
      stdio: [inputFilePath ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    if (inputFilePath) {
      fs.createReadStream(inputFilePath).pipe(child.stdin);
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`命令退出码 ${code}: ${cmd} ${cmdArgs.join(' ')}\n${stderr}`));
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.fromDir) {
    throw new Error('请指定备份目录：--from backups/prod-xxxx');
  }
  if (!args.yes) {
    throw new Error('恢复操作会覆盖当前数据库与上传持久卷，请显式传入 --yes 确认执行');
  }

  const fromDir = path.resolve(args.fromDir);
  const manifestPath = path.join(fromDir, 'manifest.json');
  const pgDumpPath = path.join(fromDir, 'postgres.dump');
  const uploadsTarPath = path.join(fromDir, 'uploads.tar.gz');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  for (const [name, meta] of Object.entries(manifest.files)) {
    const actual = sha256File(path.join(fromDir, name));
    if (actual !== meta.sha256) {
      throw new Error(`备份文件校验失败：${name}（预期 ${meta.sha256}，实际 ${actual}）`);
    }
  }
  console.log('[restore] SHA-256 校验通过');

  const env = readEnvFile(args.envFile);
  const pgUser = env.POSTGRES_USER || 'postgres';
  const pgDb = env.POSTGRES_DB || 'digital_twin';
  const baseComposeArgs = ['compose', '-f', args.composeFile, '--env-file', args.envFile];

  console.log('[restore] 1/4 停止 widget-server 释放数据库连接...');
  await runCmd('docker', [...baseComposeArgs, 'stop', 'widget-server']);

  console.log('[restore] 2/4 恢复上传持久卷 (/app/uploads)...');
  await runCmd(
    'docker',
    [
      ...baseComposeArgs,
      'run',
      '--rm',
      '-T',
      '--no-deps',
      '--entrypoint',
      'sh',
      'widget-server',
      '-c',
      'find /app/uploads -mindepth 1 -delete && tar -xzf - -C /app/uploads',
    ],
    uploadsTarPath,
  );

  console.log(`[restore] 3/4 重建数据库并按 TimescaleDB 规范恢复 PostgreSQL (${pgDb})...`);
  // 校验库名仅含安全标识符，防止 SQL 注入
  if (!/^[a-zA-Z0-9_]+$/.test(pgDb)) {
    throw new Error(`非法数据库名：${pgDb}`);
  }
  // 1) 重建干净目标库（TimescaleDB 不支持对已加载扩展的旧库直接 pg_restore --clean）
  await runCmd('docker', [
    ...baseComposeArgs,
    'exec',
    '-T',
    'postgres',
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    pgUser,
    '-d',
    'postgres',
    '-c',
    `DROP DATABASE IF EXISTS "${pgDb}" WITH (FORCE);`,
  ]);
  await runCmd('docker', [
    ...baseComposeArgs,
    'exec',
    '-T',
    'postgres',
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    pgUser,
    '-d',
    'postgres',
    '-c',
    `CREATE DATABASE "${pgDb}";`,
  ]);
  // 2) 安装 TimescaleDB 扩展并进入 pre_restore 状态
  await runCmd('docker', [
    ...baseComposeArgs,
    'exec',
    '-T',
    'postgres',
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    pgUser,
    '-d',
    pgDb,
    '-c',
    'CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT timescaledb_pre_restore();',
  ]);
  // 3) 恢复备份数据（TimescaleDB pre_restore 模式下 CREATE EXTENSION IF NOT EXISTS 为空操作）
  await runCmd(
    'docker',
    [
      ...baseComposeArgs,
      'exec',
      '-T',
      'postgres',
      'pg_restore',
      '-U',
      pgUser,
      '-d',
      pgDb,
      '--no-owner',
      '--no-privileges',
    ],
    pgDumpPath,
  );
  // 4) 退出 post_restore 状态并恢复后台作业
  await runCmd('docker', [
    ...baseComposeArgs,
    'exec',
    '-T',
    'postgres',
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    pgUser,
    '-d',
    pgDb,
    '-c',
    'SELECT timescaledb_post_restore();',
  ]);

  console.log('[restore] 4/4 重新启动 widget-server...');
  await runCmd('docker', [...baseComposeArgs, 'start', 'widget-server']);
  console.log('[restore] 恢复完成，请检查 /healthz 与业务页面确认。');
}

main().catch((err) => {
  console.error('[restore] 失败：', err instanceof Error ? err.message : err);
  process.exit(1);
});
