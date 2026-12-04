import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import {
  buildCodebuddyChildEnv,
  buildCodebuddyPermissionArgs,
  buildCodebuddyResumeCommand,
  clearCodebuddyCaches,
  CODEBUDDY_BINARY_CACHE_TTL_MS,
  CODEBUDDY_MODELS_CACHE_TTL_MS,
  CODEBUDDY_REASONING_EFFORTS,
  createCodebuddyQuotaReader,
  detectCodebuddyBinary,
  isValidCodebuddyEffort,
  isValidCodebuddyModel,
  isValidCodebuddySessionId,
  listCodebuddyModels,
  normalizeCodebuddyResetDay,
  parseCodebuddyHelpModels,
  readCodebuddyConfigDefaultModel,
  readCodebuddyLocalCredits,
  readCodebuddyLocalStorageCatalog,
  resolveCodebuddyCycleBounds,
  runCodebuddyExec
} from '../lib/codebuddy-bridge.mjs';

function makeTempDir(prefix = 'agy-codebuddy-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

function makeFakeSpawnForNodeScript(scriptPath, expectedBin) {
  return (cmd, args, opts) => {
    assert.equal(cmd, expectedBin);
    assert.equal(opts?.shell, false);
    assert.equal(opts?.windowsHide, true);
    return spawn(process.execPath, [scriptPath, ...args], {
      ...opts,
      shell: false,
      windowsHide: true
    });
  };
}

test('detectCodebuddyBinary probes PATH and platform paths, requires exit code 0, and caches by TTL', async () => {
  clearCodebuddyCaches();
  let clock = 100_000;
  let probeCalls = 0;

  // 1. Failing --version never reports available
  const noneRes = await detectCodebuddyBinary({
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: p => p === '/Users/tester/.local/bin/codebuddy',
    execFn: async (cmd, args) => {
      probeCalls += 1;
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (args[0] === '--version') return { ok: false, exitCode: 1, stdout: '', stderr: 'crash' };
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(noneRes.available, false);
  assert.equal(noneRes.path, '');
  const callsAfterNone = probeCalls;

  // Within TTL -> cached
  clock += CODEBUDDY_BINARY_CACHE_TTL_MS - 1000;
  const cachedRes = await detectCodebuddyBinary({
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: () => true,
    execFn: async () => {
      probeCalls += 1;
      return { ok: true, exitCode: 0, stdout: '2.188.1\n', stderr: '' };
    }
  });
  assert.equal(cachedRes.available, false);
  assert.equal(probeCalls, callsAfterNone);

  // force: true finds ~/.local/bin/codebuddy
  const localBin = '/Users/tester/.local/bin/codebuddy';
  const localHit = await detectCodebuddyBinary({
    force: true,
    platform: 'darwin',
    home: '/Users/tester',
    env: { PATH: '/usr/bin' },
    now: () => clock,
    existsFn: p => p === localBin || p === '/Users/tester/.codebuddy',
    execFn: async (cmd, args) => {
      if (cmd === 'which') return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      if (cmd === localBin && args[0] === '--version') {
        return { ok: true, exitCode: 0, stdout: '2.188.1\n', stderr: '' };
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(localHit.available, true);
  assert.equal(localHit.path, localBin);
  assert.equal(localHit.version, '2.188.1');
  assert.equal(localHit.source, 'codebuddy-cli');
  assert.equal(localHit.fromPath, false);
  assert.equal(localHit.hasCodebuddyHome, true);

  // Windows PATH + shim discovery
  const winExe = 'C:\\FakeAppData\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.exe';
  const winRes = await detectCodebuddyBinary({
    force: true,
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: { PATH: 'C:\\FakeAppData\\npm', LOCALAPPDATA: 'C:\\FakeLocal', APPDATA: 'C:\\FakeAppData' },
    existsFn: p => p === winExe,
    execFn: async (cmd, args) => {
      if (cmd === 'where.exe') return { ok: true, exitCode: 0, stdout: 'C:\\FakeAppData\\npm\\codebuddy.cmd\r\n', stderr: '' };
      if (cmd === winExe && args[0] === '--version') return { ok: true, exitCode: 0, stdout: 'codebuddy 2.189.0\r\n', stderr: '' };
      return { ok: false, exitCode: 1, stdout: '', stderr: '' };
    }
  });
  assert.equal(winRes.available, true);
  assert.equal(winRes.path, winExe);
  assert.equal(winRes.version, '2.189.0');
  assert.equal(winRes.fromPath, true);
});

test('validators, buildCodebuddyChildEnv, permission args, and resume command enforce strict safety boundaries', async () => {
  assert.equal(isValidCodebuddyModel('step-5'), true);
  assert.equal(isValidCodebuddyModel('hy4flash-free'), true);
  assert.equal(isValidCodebuddyModel('-bad'), false);
  assert.equal(isValidCodebuddyModel('bad\nmodel'), false);
  assert.equal(isValidCodebuddyModel(''), false);

  for (const eff of CODEBUDDY_REASONING_EFFORTS) {
    assert.equal(isValidCodebuddyEffort(eff), true);
  }
  assert.equal(isValidCodebuddyEffort('ultra'), false);
  assert.equal(isValidCodebuddyEffort(''), false);

  assert.equal(isValidCodebuddySessionId('01a23b4f-774f-7c3e-9879-2e98cca46087'), true);
  assert.equal(isValidCodebuddySessionId('cb:1234'), true);
  assert.equal(isValidCodebuddySessionId('../bad'), false);

  const childEnv = await buildCodebuddyChildEnv({
    PATH: '/usr/bin',
    CODEBUDDY_IS_SANDBOX: '1',
    codebuddy_session_id: 'old-session',
    HTTP_PROXY: 'http://user:pass@127.0.0.1:7890'
  });
  assert.equal(Object.hasOwn(childEnv, 'CODEBUDDY_IS_SANDBOX'), false);
  assert.equal(Object.hasOwn(childEnv, 'codebuddy_session_id'), false);
  assert.equal(childEnv.NO_COLOR, '1');
  assert.equal(childEnv.HTTP_PROXY, 'http://user:pass@127.0.0.1:7890');

  assert.deepEqual(buildCodebuddyPermissionArgs('read-only', { disableAllTools: true }), [
    '--permission-mode', 'dontAsk', '--tools', ''
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('read-only'), [
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Glob,Grep,LSP',
    '--disallowedTools', 'Write,Edit,NotebookEdit,Bash,PowerShell,Agent,WebFetch,WebSearch'
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('workspace-write'), [
    '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Glob,Grep,Edit,Write,NotebookEdit,LSP',
    '--disallowedTools', 'Bash,PowerShell'
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('workspace-exec'), [
    '--permission-mode', 'bypassPermissions'
  ]);
  assert.deepEqual(buildCodebuddyPermissionArgs('full-access'), [
    '--permission-mode', 'bypassPermissions'
  ]);

  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/usr/local/bin/codebuddy', fromPath: true, sessionId: '01a23b4f-774f' }),
    'codebuddy --resume 01a23b4f-774f'
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: '/opt/my tools/codebuddy', fromPath: false, sessionId: '01a23b4f-774f', platform: 'darwin' }),
    "'/opt/my tools/codebuddy' --resume 01a23b4f-774f"
  );
  assert.equal(
    buildCodebuddyResumeCommand({ binPath: 'C:\\Program Files\\codebuddy.exe', fromPath: false, sessionId: '01a23b4f-774f', platform: 'win32' }),
    '"C:\\Program Files\\codebuddy.exe" --resume 01a23b4f-774f'
  );
  assert.equal(buildCodebuddyResumeCommand({ binPath: 'codebuddy', fromPath: true, sessionId: '../evil' }), '');
});

test('listCodebuddyModels parses --help models, falls back to local_storage, preserves order, and caches', async () => {
  clearCodebuddyCaches();
  const tmp = makeTempDir('agy-cb-catalog-');
  try {
    const home = tmp.dir;
    const cbHome = join(home, '.codebuddy');
    mkdirSync(join(cbHome, 'local_storage'), { recursive: true });
    writeFileSync(join(cbHome, 'settings.json'), JSON.stringify({ model: 'step-5' }));
    writeFileSync(join(cbHome, 'local_storage', 'entry_agents.info'), JSON.stringify({
      0: {
        data: {
          agents: [
            { models: ['hy4flash-free', 'glm-5.4', 'deepseek-v4.1-flash'] }
          ]
        }
      }
    }));

    assert.equal(readCodebuddyConfigDefaultModel({ home }), 'step-5');
    assert.deepEqual(readCodebuddyLocalStorageCatalog({ home }), ['hy4flash-free', 'glm-5.4', 'deepseek-v4.1-flash']);

    const helpText = `
Options:
  --model <model>   Model for the current session. Please provide the model ID. Currently supported: (hy4std, hy4flash-free, step-5,
                    glm-5.4, Custom-Case-Model)
`;
    assert.deepEqual(parseCodebuddyHelpModels(helpText), [
      'hy4std', 'hy4flash-free', 'step-5', 'glm-5.4', 'Custom-Case-Model'
    ]);

    let clock = 500_000;
    let helpCalls = 0;
    const res1 = await listCodebuddyModels({
      home,
      env: { PATH: '/usr/local/bin' },
      now: () => clock,
      detectFn: async () => ({
        available: true,
        path: '/usr/local/bin/codebuddy',
        version: '2.188.1',
        source: 'codebuddy-cli',
        fromPath: true,
        hasCodebuddyHome: true
      }),
      execFn: async (_cmd, args) => {
        if (args[0] === '--help') {
          helpCalls += 1;
          return { ok: true, exitCode: 0, stdout: helpText, stderr: '' };
        }
        return { ok: false, exitCode: 1, stdout: '', stderr: '' };
      }
    });
    assert.equal(res1.available, true);
    assert.equal(res1.catalogSource, 'cli-help');
    assert.equal(res1.defaultModel, 'step-5');
    assert.deepEqual(res1.models.map(m => m.model), ['hy4std', 'hy4flash-free', 'step-5', 'glm-5.4', 'Custom-Case-Model']);
    assert.equal(res1.models.find(m => m.model === 'step-5')?.isDefault, true);
    assert.deepEqual(res1.models[0].supportedReasoningEfforts.map(e => e.reasoningEffort), [...CODEBUDDY_REASONING_EFFORTS]);
    assert.equal(helpCalls, 1);

    // Cached within TTL
    clock += CODEBUDDY_MODELS_CACHE_TTL_MS - 1000;
    await listCodebuddyModels({
      home,
      env: { PATH: '/usr/local/bin' },
      now: () => clock,
      detectFn: async () => ({ available: true, path: '/usr/local/bin/codebuddy', version: '2.188.1', source: 'codebuddy-cli', fromPath: true, hasCodebuddyHome: true }),
      execFn: async () => { helpCalls += 1; return { ok: true, exitCode: 0, stdout: helpText, stderr: '' }; }
    });
    assert.equal(helpCalls, 1);

    // Fallback to local_storage when --help has no model list
    const resFallback = await listCodebuddyModels({
      force: true,
      home,
      env: { PATH: '/usr/local/bin' },
      now: () => clock,
      detectFn: async () => ({ available: true, path: '/usr/local/bin/codebuddy', version: '2.188.1', source: 'codebuddy-cli', fromPath: true, hasCodebuddyHome: true }),
      execFn: async () => ({ ok: true, exitCode: 0, stdout: 'Usage: codebuddy', stderr: '' })
    });
    assert.equal(resFallback.catalogSource, 'local-storage');
    assert.deepEqual(resFallback.models.map(m => m.model), ['step-5', 'hy4flash-free', 'glm-5.4', 'deepseek-v4.1-flash']);
  } finally {
    tmp.clean();
  }
});

test('listCodebuddyModels decompresses gzipped local_storage metadata, sorts newest mtime first, enriches CLI models, and strips middle dots', async () => {
  clearCodebuddyCaches();
  const tmp = makeTempDir('agy-cb-gzip-');
  try {
    const home = tmp.dir;
    const storageDir = join(home, '.codebuddy', 'local_storage');
    mkdirSync(storageDir, { recursive: true });

    const encodeInfo = payload => JSON.stringify(gzipSync(JSON.stringify(payload)).toString('base64'));
    const olderPath = join(storageDir, 'entry_aaa_old.info');
    const newerPath = join(storageDir, 'entry_zzz_new.info');
    writeFileSync(olderPath, encodeInfo({
      models: [
        { id: 'step-5', name: 'Old Step-5', maxInputTokens: 128000, reasoning: { defaultEffort: 'low', supportedEfforts: ['low'] } }
      ]
    }));
    writeFileSync(newerPath, encodeInfo({
      models: [
        { id: 'default', name: 'Default', credits: 'x2.00 credits', maxInputTokens: 200000, maxAllowedSize: 56000 },
        {
          id: 'hy4flash-free',
          name: 'Hy4 flash',
          credits: 'x0.00 credits',
          descriptionEn: 'Tencent · Free tier · Fast reasoning',
          maxInputTokens: 960000,
          maxAllowedSize: 1000000,
          isDefault: true,
          reasoning: { defaultEffort: 'high', supportedEfforts: ['high'] }
        },
        {
          id: 'step-5',
          name: 'Step-5',
          credits: 'x0.33 credits',
          descriptionEn: 'Step · Multi-level',
          maxInputTokens: 1000000,
          maxAllowedSize: 1000000,
          reasoning: { defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high'] }
        },
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek-V4.1-Flash',
          maxInputTokens: 1000000,
          reasoning: { defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] }
        },
        {
          id: 'hunyuan-chat',
          name: 'Hunyuan-Turbos',
          maxInputTokens: 200000,
          supportsReasoning: false
        },
        { id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha' }
      ]
    }));
    utimesSync(olderPath, 1000, 1000);
    utimesSync(newerPath, 2000, 2000);

    const helpText = 'Currently supported: (hy4flash-free, step-5, deepseek-v4.1-flash, hunyuan-chat)';
    const res = await listCodebuddyModels({
      force: true,
      home,
      env: { PATH: '/usr/local/bin' },
      detectFn: async () => ({ available: true, path: '/usr/local/bin/codebuddy', version: '2.188.1', source: 'codebuddy-cli', fromPath: true, hasCodebuddyHome: true }),
      execFn: async () => ({ ok: true, exitCode: 0, stdout: helpText, stderr: '' })
    });

    assert.equal(res.catalogSource, 'cli-help');
    assert.equal(res.defaultModel, 'hy4flash-free');
    assert.equal(res.defaultEffort, 'high');
    assert.deepEqual(res.models.map(m => m.model), ['hy4flash-free', 'step-5', 'deepseek-v4.1-flash', 'hunyuan-chat']);

    const hy4 = res.models.find(m => m.model === 'hy4flash-free');
    assert.equal(hy4.isDefault, true);
    assert.equal(hy4.displayName, 'Hy4 flash');
    assert.equal(hy4.contextWindow, 1000000);
    assert.equal(hy4.defaultReasoningEffort, 'high');
    assert.deepEqual(hy4.supportedReasoningEfforts.map(e => e.reasoningEffort), ['high']);
    assert.doesNotMatch(hy4.description, /[\u00b7\u2022\u2027\u30fb]/u);

    const step5 = res.models.find(m => m.model === 'step-5');
    assert.equal(step5.displayName, 'Step-5');
    assert.equal(step5.contextWindow, 1000000);
    assert.deepEqual(step5.supportedReasoningEfforts.map(e => e.reasoningEffort), ['low', 'medium', 'high']);

    const hyChat = res.models.find(m => m.model === 'hunyuan-chat');
    assert.equal(hyChat.supportsReasoning, false);
    assert.deepEqual(hyChat.supportedReasoningEfforts, []);
    assert.equal(res.models.some(m => m.model === 'hunyuan-image-alpha' || m.model === 'default'), false);
  } finally {
    tmp.clean();
  }
});

test('runCodebuddyExec parses stream-json events, tool diffs, contextUsed, modelUsage, stdin prompt, and --resume/--effort/--max-turns', async () => {
  const tmp = makeTempDir('agy-cb-exec-');
  try {
    const ws = join(tmp.dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const fakeScript = join(tmp.dir, 'fake-codebuddy.mjs');
    const argsDump = join(tmp.dir, 'args.json');
    const stdinDump = join(tmp.dir, 'stdin.txt');
    const envDump = join(tmp.dir, 'env.json');

    writeFileSync(fakeScript, `
import { writeFileSync } from 'node:fs';
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { prompt += c; });
process.stdin.on('end', () => {
  writeFileSync(${JSON.stringify(argsDump)}, JSON.stringify(process.argv.slice(2)));
  writeFileSync(${JSON.stringify(stdinDump)}, prompt);
  writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({
    NO_COLOR: process.env.NO_COLOR || '',
    HAS_SANDBOX: Object.hasOwn(process.env, 'CODEBUDDY_IS_SANDBOX')
  }));
  const lines = [
    { type: 'system', subtype: 'init', session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087', model: 'step-5' },
    {
      type: 'assistant',
      message: {
        model: 'step-5',
        content: [
          { type: 'thinking', thinking: 'Inspect package.json and update app.js' },
          { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: ${JSON.stringify(join(ws, 'package.json'))} } },
          { type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: ${JSON.stringify(join(ws, 'src', 'app.js'))}, old_string: 'const a = 1;', new_string: 'const a = 2;\\nconst b = 3;' } },
          { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'npm test' } }
        ]
      }
    },
    {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu_read', content: [{ type: 'text', text: '{"name":"demo"}' }], is_error: false },
          { type: 'tool_result', tool_use_id: 'tu_edit', content: 'Updated', is_error: false },
          { type: 'tool_result', tool_use_id: 'tu_bash', content: 'All passed', is_error: false }
        ]
      }
    },
    {
      type: 'system',
      subtype: 'usage_update',
      session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087',
      _meta: {
        'codebuddy.ai/contextUsed': 12500,
        'codebuddy.ai/turnUsage': {
          stage: { usage: { input_tokens: 12500, output_tokens: 120, cache_read_input_tokens: 5000 } },
          total: { usage: { input_tokens: 24000, output_tokens: 180, cache_read_input_tokens: 5000 } }
        }
      }
    },
    {
      type: 'assistant',
      message: {
        model: 'step-5',
        content: [{ type: 'text', text: 'Updated src/app.js and ran tests.' }]
      }
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Updated src/app.js and ran tests.',
      session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087',
      duration_ms: 2500,
      duration_api_ms: 2000,
      usage: { input_tokens: 24000, output_tokens: 180, cache_read_input_tokens: 5000 },
      modelUsage: { 'step-5': { contextWindow: 256000, inputTokens: 12500, outputTokens: 180 } },
      _meta: { 'codebuddy.ai/contextUsed': 12500 }
    }
  ];
  for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
});
`, 'utf8');

    const updates = [];
    const res = await runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      fromPath: true,
      prompt: 'Update app.js',
      systemPrompt: 'Be concise',
      cwd: ws,
      permission: 'workspace-exec',
      model: 'step-5',
      reasoningEffort: 'high',
      maxSteps: 6,
      env: { ...process.env, CODEBUDDY_IS_SANDBOX: '1' },
      spawnFn: makeFakeSpawnForNodeScript(fakeScript, '/usr/local/bin/codebuddy'),
      onStepUpdate: snap => updates.push(snap.phase)
    });

    assert.equal(res.ok, true);
    assert.equal(res.codebuddySessionId, '01a23b4f-774f-7c3e-9879-2e98cca46087');
    assert.equal(res.resolvedModel, 'step-5');
    assert.equal(res.resumeCommand, 'codebuddy --resume 01a23b4f-774f-7c3e-9879-2e98cca46087');
    assert.equal(res.text, 'Updated src/app.js and ran tests.');
    assert.deepEqual(res.usage, { inputTokens: 24000, cachedInputTokens: 5000, outputTokens: 180, totalTokens: 24180 });
    // Context window uses codebuddy.ai/contextUsed (12500), NOT cumulative input_tokens (24000)
    assert.equal(res.contextWindow, 256000);
    assert.deepEqual(res.codebuddyContextWindow, {
      usedTokens: 12500,
      cachedTokens: 5000,
      newInputTokens: 7500,
      maxTokens: 256000,
      usedPercent: 4.9,
      cacheHitPercent: 40
    });
    assert.equal(res.speedTps, 90);
    assert.deepEqual(res.touchedFiles, [{ path: 'src/app.js', added: 2, removed: 1 }]);
    assert.equal(res.totalAdded, 2);
    assert.equal(res.totalRemoved, 1);
    assert.equal(res.steps.length, 1);
    assert.equal(res.steps[0].thinking, 'Inspect package.json and update app.js');
    assert.equal(res.steps[0].text, 'Updated src/app.js and ran tests.');
    assert.deepEqual(res.steps[0].toolCalls.map(t => [t.name, t.ok]), [
      ['read_file', true],
      ['edit_file', true],
      ['run_command', true]
    ]);
    assert.ok(updates.includes('thinking') && updates.includes('tool') && updates.includes('completed'));

    const passedArgs = JSON.parse(await (await import('node:fs/promises')).readFile(argsDump, 'utf8'));
    assert.deepEqual(passedArgs, [
      '-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config',
      '--permission-mode', 'bypassPermissions',
      '--model', 'step-5', '--effort', 'high', '--append-system-prompt', 'Be concise', '--max-turns', '6'
    ]);
    const passedEnv = JSON.parse(await (await import('node:fs/promises')).readFile(envDump, 'utf8'));
    assert.equal(passedEnv.NO_COLOR, '1');
    assert.equal(passedEnv.HAS_SANDBOX, false);
    const passedPrompt = await (await import('node:fs/promises')).readFile(stdinDump, 'utf8');
    assert.equal(passedPrompt, 'Update app.js');
  } finally {
    tmp.clean();
  }
});

test('runCodebuddyExec handles is_error result, ephemeral/resume flags, abort, total timeout, and idle watchdog', async () => {
  const makeMockChildSpawn = handler => (_bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 424242;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = sig => {
      child.killed = true;
      child.signalCode = sig || 'SIGTERM';
      queueMicrotask(() => {
        if (child.exitCode === null) {
          child.exitCode = 1;
          child.emit('close', 1);
        }
      });
      return true;
    };
    // Keep a ref'd handle simulating a live OS child process so Node 22 does not exit before unref'd timers fire.
    const keepAlive = setTimeout(() => {}, 10_000);
    const clearKeepAlive = () => clearTimeout(keepAlive);
    child.once('close', clearKeepAlive);
    child.once('error', clearKeepAlive);
    handler(child, args, opts);
    return child;
  };

  // 1. Ephemeral + resume args + is_error result failure
  let capturedArgs = null;
  await assert.rejects(
    runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      fromPath: true,
      prompt: 'Run failing check',
      ephemeral: true,
      sessionId: '01a23b4f-774f-7c3e-9879-2e98cca46087',
      spawnFn: makeMockChildSpawn((child, args) => {
        capturedArgs = args;
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: 'Auth token expired for http://u:secret@proxy.local:8080'
          }) + '\n');
          child.exitCode = 0;
          child.emit('close', 0);
        });
      })
    }),
    err => {
      assert.equal(err.code, 'codebuddy-exec-failed');
      assert.ok(err.message.includes('http://***@proxy.local:8080'));
      assert.equal(err.message.includes('u:secret'), false);
      return true;
    }
  );
  assert.ok(capturedArgs.includes('--no-session-persistence'));
  assert.ok(capturedArgs.includes('--resume'));
  assert.ok(capturedArgs.includes('01a23b4f-774f-7c3e-9879-2e98cca46087'));

  // 2. Abort signal
  const ac = new AbortController();
  const abortPromise = runCodebuddyExec({
    binPath: '/usr/local/bin/codebuddy',
    prompt: 'Wait forever',
    signal: ac.signal,
    spawnFn: makeMockChildSpawn(() => {
      setTimeout(() => ac.abort(new Error('Cancelled by test')), 20);
    })
  });
  await assert.rejects(abortPromise, err => err.code === 'ABORT_ERR');

  // 3. Idle watchdog timeout
  await assert.rejects(
    runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      prompt: 'Stall',
      timeoutMs: 5_000,
      idleTimeoutMs: 40,
      spawnFn: makeMockChildSpawn(() => {})
    }),
    err => err.code === 'TIMEOUT' && /stalled/i.test(err.message)
  );

  // 4. Total timeout
  await assert.rejects(
    runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      prompt: 'Run long',
      timeoutMs: 40,
      idleTimeoutMs: 5_000,
      spawnFn: makeMockChildSpawn(child => {
        const iv = setInterval(() => {
          if (child.killed) { clearInterval(iv); return; }
          child.stdout.write('{"type":"system","subtype":"status"}\n');
        }, 15);
        child.once('close', () => clearInterval(iv));
      })
    }),
    err => err.code === 'TIMEOUT' && /timed out/i.test(err.message)
  );
  await delay(10);
});

test('runCodebuddyExec bounds oversized newline-less stdout lines and blocks workspace-write escapes', async () => {
  const makeMockChildSpawn = handler => (_bin, args, opts) => {
    const child = new EventEmitter();
    child.pid = 515151;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = sig => {
      child.killed = true;
      child.signalCode = sig || 'SIGTERM';
      queueMicrotask(() => {
        if (child.exitCode === null) {
          child.exitCode = 1;
          child.emit('close', 1);
        }
      });
      return true;
    };
    // Keep a ref'd handle simulating a live OS child process so Node 22 does not exit before unref'd timers fire.
    const keepAlive = setTimeout(() => {}, 10_000);
    const clearKeepAlive = () => clearTimeout(keepAlive);
    child.once('close', clearKeepAlive);
    child.once('error', clearKeepAlive);
    handler(child, args, opts);
    return child;
  };

  // 1. Oversized newline-less stdout chunk is discarded safely and later NDJSON lines still parse
  const boundedRes = await runCodebuddyExec({
    binPath: '/usr/local/bin/codebuddy',
    fromPath: true,
    prompt: 'Check stream bounds',
    maxStdoutLineBytes: 256,
    spawnFn: makeMockChildSpawn(child => {
      queueMicrotask(() => {
        child.stdout.write('{"type":"noise","blob":"' + 'x'.repeat(400));
        child.stdout.write('still-huge-no-newline');
        child.stdout.write('end-of-oversized-line\n');
        child.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Recovered cleanly after oversized line',
          session_id: '01a23b4f-774f-7c3e-9879-2e98cca46087'
        }) + '\n');
        child.exitCode = 0;
        child.emit('close', 0);
      });
    })
  });
  assert.equal(boundedRes.ok, true);
  assert.equal(boundedRes.text, 'Recovered cleanly after oversized line');

  // 2. workspace-write rejects Write/Edit targeting outside cwd and terminates child
  const tmp = makeTempDir('agy-cb-boundary-');
  try {
    let killedChild = false;
    const escapeRes = await runCodebuddyExec({
      binPath: '/usr/local/bin/codebuddy',
      prompt: 'Try outside write',
      cwd: tmp.dir,
      permission: 'workspace-write',
      spawnFn: makeMockChildSpawn(child => {
        const origKill = child.kill;
        child.kill = sig => {
          killedChild = true;
          return origKill(sig);
        };
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_escape',
                  name: 'Write',
                  input: { file_path: '../outside.txt', content: 'pwned' }
                }
              ]
            }
          }) + '\n');
        });
      })
    });
    assert.equal(killedChild, true);
    assert.equal(escapeRes.ok, false);
    assert.equal(escapeRes.code, 'workspace-boundary-violation');
    assert.ok(/outside workspace cwd/i.test(escapeRes.error));
  } finally {
    tmp.clean();
  }
});

test('readCodebuddyLocalCredits and createCodebuddyQuotaReader aggregate today/month credits, deduplicate messageId, and skip old months', async () => {
  const tmp = makeTempDir('agy-cb-credits-');
  try {
    const home = tmp.dir;
    // Missing ~/.codebuddy -> null
    assert.equal(readCodebuddyLocalCredits({ home }), null);

    const cbHome = join(home, '.codebuddy');
    const projA = join(cbHome, 'projects', 'proj-a');
    mkdirSync(projA, { recursive: true });
    const nowMs = new Date(2026, 5, 15, 14, 30, 0).getTime();
    const todayTs = new Date(2026, 5, 15, 9, 0, 0).getTime();
    const monthEarlierTs = new Date(2026, 5, 3, 18, 0, 0).getTime();
    const prevMonthTs = new Date(2026, 4, 28, 23, 0, 0).getTime();

    // Empty projects -> 0/0 with next-month reset timestamp
    const emptyRes = readCodebuddyLocalCredits({ home, now: () => nowMs });
    assert.deepEqual(emptyRes, {
      todayCredits: 0,
      monthCredits: 0,
      resetsAt: Math.floor(new Date(2026, 6, 1, 0, 0, 0).getTime() / 1000),
      cycleStartAt: Math.floor(new Date(2026, 5, 1, 0, 0, 0).getTime() / 1000),
      resetDay: 1,
      observedAt: nowMs
    });

    const jsonlA = join(projA, 'sess-1.jsonl');
    const jsonlOld = join(projA, 'sess-old.jsonl');
    writeFileSync(jsonlA, [
      JSON.stringify({ id: 'e1', timestamp: todayTs, providerData: { messageId: 'm1', rawUsage: { credit: 1.25 } } }),
      // Duplicate messageId should not double-count
      JSON.stringify({ id: 'e2', timestamp: todayTs + 1000, providerData: { messageId: 'm1', rawUsage: { credit: 1.25 } } }),
      // Free model credit=0 ignored
      JSON.stringify({ id: 'e3', timestamp: todayTs + 2000, providerData: { messageId: 'm2', rawUsage: { credit: 0 } } }),
      JSON.stringify({ id: 'e4', timestamp: monthEarlierTs, providerData: { messageId: 'm3', rawUsage: { credit: 4.5 } } }),
      // Old month line inside active file ignored by timestamp check
      JSON.stringify({ id: 'e5', timestamp: prevMonthTs, providerData: { messageId: 'm4', rawUsage: { credit: 99 } } }),
      '{corrupt partial line'
    ].join('\n'));
    writeFileSync(jsonlOld, JSON.stringify({
      id: 'e6',
      timestamp: prevMonthTs,
      providerData: { messageId: 'm5', rawUsage: { credit: 50 } }
    }) + '\n');
    utimesSync(jsonlOld, new Date(prevMonthTs), new Date(prevMonthTs));
    utimesSync(jsonlA, new Date(todayTs), new Date(todayTs));

    let clock = nowMs;
    const reader = createCodebuddyQuotaReader({ home, now: () => clock });
    const first = await reader();
    assert.equal(first.todayCredits, 1.25);
    assert.equal(first.monthCredits, 5.75);
    assert.equal(first.resetsAt, Math.floor(new Date(2026, 6, 1, 0, 0, 0).getTime() / 1000));

    // Append a new credit record on a new file; cached within 15s unless finishedAt > lastScan or force:true
    const projB = join(cbHome, 'projects', 'proj-b');
    mkdirSync(projB, { recursive: true });
    writeFileSync(join(projB, 'sess-2.jsonl'), JSON.stringify({
      id: 'e7',
      timestamp: todayTs + 5000,
      providerData: { messageId: 'm6', rawUsage: { credit: 2.5 } }
    }) + '\n');

    clock += 2_000;
    const cached = await reader();
    assert.equal(cached.todayCredits, 1.25);

    const forced = await reader({ finishedAt: clock });
    assert.equal(forced.todayCredits, 3.75);
    assert.equal(forced.monthCredits, 8.25);

    // Custom resetDay=15 at 2026-06-15 14:30 -> cycle starts 2026-06-15 00:00, excludes 2026-06-03, resets 2026-07-15 00:00
    // Switching resetDay invalidates reader cache immediately without force:true
    const customCycle = await reader({ resetDay: 15 });
    assert.equal(customCycle.todayCredits, 3.75);
    assert.equal(customCycle.monthCredits, 3.75);
    assert.equal(customCycle.resetDay, 15);
    assert.equal(customCycle.cycleStartAt, Math.floor(new Date(2026, 5, 15, 0, 0, 0).getTime() / 1000));
    assert.equal(customCycle.resetsAt, Math.floor(new Date(2026, 6, 15, 0, 0, 0).getTime() / 1000));
  } finally {
    tmp.clean();
  }
});

test('resolveCodebuddyCycleBounds handles before/after resetDay and short-month clamping', () => {
  assert.equal(normalizeCodebuddyResetDay(0), 1);
  assert.equal(normalizeCodebuddyResetDay(99), 31);
  assert.equal(normalizeCodebuddyResetDay(15.4), 15);

  // Dec 4 with resetDay=15 -> Nov 15 00:00 .. Dec 15 00:00
  const dec4Bounds = resolveCodebuddyCycleBounds(new Date(2026, 11, 4, 10, 0, 0).getTime(), 15);
  assert.equal(dec4Bounds.cycleStartAt, Math.floor(new Date(2026, 10, 15, 0, 0, 0).getTime() / 1000));
  assert.equal(dec4Bounds.resetsAt, Math.floor(new Date(2026, 11, 15, 0, 0, 0).getTime() / 1000));

  // Mar 15 with resetDay=31 -> Feb 28 00:00 .. Mar 31 00:00
  const mar15Bounds = resolveCodebuddyCycleBounds(new Date(2026, 2, 15, 10, 0, 0).getTime(), 31);
  assert.equal(mar15Bounds.cycleStartAt, Math.floor(new Date(2026, 1, 28, 0, 0, 0).getTime() / 1000));
  assert.equal(mar15Bounds.resetsAt, Math.floor(new Date(2026, 2, 31, 0, 0, 0).getTime() / 1000));
});
