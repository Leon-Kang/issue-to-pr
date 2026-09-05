import { spawnSync } from 'node:child_process';

import { ErrorCode, brief, fail } from './errors.js';

/**
 * Child process access, injectable so provider tests never shell out.
 *
 * Commands are always argument arrays, never strings: a shell would turn an
 * issue summary or branch name into an injection vector.
 */
export function createRunner({ spawn = spawnSync } = {}) {
  return function run(command, args, { cwd, input, env } = {}) {
    const result = spawn(command, args, {
      cwd,
      input,
      env,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });

    if (result.error?.code === 'ENOENT') {
      fail(ErrorCode.MISSING_DEPENDENCY, `"${command}" was not found in PATH.`, { command });
    }
    if (result.error) {
      fail(ErrorCode.API_ERROR, `could not run ${command}: ${brief(result.error.message)}`, { command });
    }

    return {
      code: result.status ?? 1,
      stdout: (result.stdout ?? '').toString(),
      stderr: (result.stderr ?? '').toString(),
    };
  };
}

export const run = createRunner();

/** Runs a command that is expected to succeed; failures become typed errors. */
export function runOk(runner, command, args, { cwd, input, code = ErrorCode.API_ERROR, hint } = {}) {
  const result = runner(command, args, { cwd, input });
  if (result.code !== 0) {
    const detail = brief(result.stderr || result.stdout) || `exit ${result.code}`;
    fail(code, `${command} ${args[0] ?? ''} failed: ${detail}${hint ? ` — ${hint}` : ''}`, {
      command,
      exitCode: result.code,
    });
  }
  return result.stdout;
}

/** Runs a command and parses stdout as JSON. */
export function runJson(runner, command, args, options = {}) {
  const stdout = runOk(runner, command, args, options);
  try {
    return JSON.parse(stdout);
  } catch {
    fail(ErrorCode.API_ERROR, `${command} returned output that is not JSON`, { command });
  }
}
