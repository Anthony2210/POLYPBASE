import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverPath = fileURLToPath(
  new URL('./visual-baseline-server.py', import.meta.url),
);
const virtualenvPython = fileURLToPath(
  new URL(
    process.platform === 'win32'
      ? '../../.venv/Scripts/python.exe'
      : '../../.venv/bin/python',
    import.meta.url,
  ),
);

test('visual QA server buffers queued requests without threading', () => {
  const probe = [
    'import importlib.util, socketserver, sys',
    'spec = importlib.util.spec_from_file_location("visual_baseline_server", sys.argv[1])',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'server = module.VisualQAServer',
    'handler = module.QuietHandler',
    'print(server.request_queue_size, issubclass(server, socketserver.ThreadingMixIn), handler.timeout)',
  ].join('; ');
  const python =
    process.env.PYTHON ??
    (existsSync(virtualenvPython) ? virtualenvPython : 'python');
  const result = spawnSync(python, ['-c', probe, serverPath], {
    encoding: 'utf8',
  });

  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '64 False 2');
});
