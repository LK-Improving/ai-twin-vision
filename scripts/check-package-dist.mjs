import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const builder = fileURLToPath(new URL('../apps/frontend/builder/', import.meta.url));
const requireBuilder = createRequire(join(builder, 'package.json'));
const viteDir = dirname(requireBuilder.resolve('vite/package.json'));
const { build, preview } = await import(pathToFileURL(join(viteDir, 'dist/node/index.js')).href);
const root = await mkdtemp(join(tmpdir(), 'dt-package-dist-'));
const imports = {
  '@dt/layout-engine': 'screenToCanvas',
  '@dt/layout-engine/core': 'resizeRect',
  '@dt/layout-engine/vue': 'useCanvasDrop',
  '@dt/data-processor': 'getComputeClient',
  '@dt/rendering-engine': 'batchLocalToCartographic',
  '@dt/widgets': 'getWidget',
  '@dt/code-editor': 'CodeEditor',
};
const styles = ['@dt/widgets/style.css', '@dt/code-editor/style.css'];
const importCode = Object.entries(imports)
  .map(
    ([name, symbol]) =>
      `import { ${symbol} } from '${name}';\nif (${symbol} == null) throw new Error('${symbol}');`,
  )
  .join('\n');

try {
  await symlink(join(builder, 'node_modules'), join(root, 'node_modules'), 'junction');
  const checkFile = join(root, 'exports.mts');
  await writeFile(checkFile, importCode);
  execFileSync(process.execPath, ['--input-type=module', '-e', importCode], {
    cwd: root,
    stdio: 'inherit',
  });

  const checkTypes = async (names, module, moduleResolution) => {
    await writeFile(
      checkFile,
      names.map((name) => `import { ${imports[name]} } from '${name}';`).join('\n'),
    );
    const program = ts.createProgram([checkFile], {
      module,
      moduleResolution,
      noEmit: true,
      strict: true,
      types: [],
      target: ts.ScriptTarget.ES2022,
    });
    const errors = ts.getPreEmitDiagnostics(program);
    assert.equal(
      errors.length,
      0,
      errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'),
    );
  };
  await checkTypes(Object.keys(imports), ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext);
  await checkTypes(Object.keys(imports), ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler);

  const dist = fileURLToPath(new URL('../packages/data-processor/dist/', import.meta.url));
  const entry = await readFile(join(dist, 'index.js'), 'utf8');
  for (const kind of ['compute', 'sandbox']) {
    const matches = [
      ...entry.matchAll(new RegExp(`['"](\\./assets/${kind}\\.worker-[^'"]+\\.js)['"]`, 'g')),
    ];
    assert.equal(matches.length, 1, `${kind} Worker 应指向包内资源`);
    await readFile(join(dist, matches[0][1]));
  }

  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><meta charset="utf-8"><script type="module" src="/main.mjs"></script>',
  );
  await writeFile(
    join(root, 'main.mjs'),
    `${importCode}\n${styles.map((name) => `import '${name}';`).join('\n')}
  const result = await getComputeClient().aggregate([{ deviceId: 'd', propertyCode: 'p', value: 42 }]);
  document.body.dataset.result = String(result[0].last);
  const host = new Worker(new URL('./sandbox-host.mjs', import.meta.url), { type: 'module' });
  host.onmessage = ({ data }) => {
    document.body.dataset.sandbox = String(data.ok ? data.value : data.error);
    host.terminate();
  };
  `,
  );
  await writeFile(
    join(root, 'sandbox-host.mjs'),
    `import { ScriptSandbox } from '@dt/data-processor';
const sandbox = new ScriptSandbox();
self.postMessage(await sandbox.runTransform('return data + 1;', 41));
sandbox.dispose();`,
  );
  const base = '/smoke/';
  await build({
    root,
    base,
    configFile: false,
    worker: { format: 'es' },
    build: {
      target: 'esnext',
      // 工作区链接解析成真实路径后，shared-types 的 CommonJS 位于 node_modules 之外。
      commonjsOptions: { include: [/node_modules/, /packages[\\/]shared-types[\\/]dist/] },
    },
  });

  if (process.argv.includes('--browser')) {
    const { chromium } = await import('@playwright/test');
    const server = await preview({
      root,
      base,
      configFile: false,
      preview: { host: '127.0.0.1', port: 0 },
    });
    let browser;
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      const { port } = server.httpServer.address();
      const response = page.waitForResponse(
        (res) => res.url().includes('/smoke/assets/compute.worker-') && res.ok(),
        { timeout: 15000 },
      );
      await Promise.all([response, page.goto(`http://127.0.0.1:${port}${base}`)]);
      await page
        .locator('body[data-result="42"][data-sandbox="42"]')
        .waitFor({ state: 'attached', timeout: 15000 });
    } finally {
      await browser?.close();
      await new Promise((resolve) => server.httpServer.close(resolve));
    }
  }
  process.stdout.write('package-dist-ok\n');
} finally {
  await rm(root, { recursive: true, force: true });
}
