import crossSpawn from 'cross-spawn';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeService } from './runtimeService.js';
import { childProcessEnv } from './childProcessEnv.js';
import { logError } from '../utils/logger.js';

/**
 * Sign-in for runtimes whose CLI only signs in interactively.
 *
 * Antigravity (`agy`) has no sign-in command: it asks the person to sign in
 * when it starts. OpenCode signs in through a menu (`opencode auth login`).
 * Neither can be driven from a background process, so Alpha opens the command
 * in its own terminal window on this desktop and the person signs in there.
 * The CLI keeps its credentials itself; Alpha never sees them.
 */
const SIGN_IN_COMMANDS: Record<string, () => { bin: string; args: string[] }> = {
  antigravity: () => ({ bin: RuntimeService.agyPath(), args: [] }),
  opencode: () => ({ bin: RuntimeService.opencodePath(), args: ['auth', 'login'] })
};

export class SignInWindowError extends Error {
  constructor(message: string, readonly status: 400 | 501) {
    super(message);
  }
}

export function opensSignInWindow(id: string): boolean {
  return id in SIGN_IN_COMMANDS;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Open an executable command file in Terminal so interactive CLIs get a TTY. */
function openMacTerminal(bin: string, args: string[]): void {
  const commandFile = path.join(os.tmpdir(), `alpha-sign-in-${randomUUID()}.command`);
  const env = childProcessEnv();
  const exports = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR']
    .filter(key => env[key])
    .map(key => `export ${key}=${shellQuote(env[key]!)}`);
  const command = [bin, ...args].map(shellQuote).join(' ');
  const script = [
    '#!/bin/zsh',
    'set +e',
    ...exports,
    'trap \'rm -f -- "$0"\' EXIT',
    'cd "$HOME" || exit 1',
    'printf "%s\\n" "Alpha opened this Terminal window for provider sign-in."',
    command,
    'status=$?',
    'printf "\\nSign-in command finished (exit %s).\\n" "$status"',
    "read -r 'REPLY?Press Return to close this Terminal window...'",
    'exit "$status"',
    ''
  ].join('\n');

  fs.writeFileSync(commandFile, script, { mode: 0o700, flag: 'wx' });
  const child = crossSpawn('/usr/bin/open', ['-a', 'Terminal', commandFile], {
    detached: true,
    stdio: 'ignore',
    env
  });
  const removeCommandFile = () => {
    try { fs.rmSync(commandFile, { force: true }); } catch { /* Terminal may already have removed it. */ }
  };
  child.on('error', err => {
    removeCommandFile();
    logError(`Could not open the ${path.basename(commandFile)} Terminal window: ${String(err)}`);
  });
  child.on('close', code => {
    if (code !== 0) {
      removeCommandFile();
      logError(`Could not open the provider sign-in Terminal window (open exited ${code}).`);
    }
  });
  child.unref();
}

/** Open the runtime's sign-in in a new terminal window on Windows or macOS. */
export function openSignInWindow(id: string): void {
  const command = SIGN_IN_COMMANDS[id];
  if (!command) throw new SignInWindowError(`${id} signs in another way.`, 400);

  const { bin, args } = command();
  if (process.platform === 'darwin') {
    openMacTerminal(bin, args);
    return;
  }
  if (process.platform !== 'win32') {
    throw new SignInWindowError('Opening a sign-in window is supported on Windows and macOS only.', 501);
  }

  // A detached console program on Windows gets its own console window.
  const child = crossSpawn(bin, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env: childProcessEnv()
  });
  child.on('error', err => logError(`Could not open the ${id} sign-in window: ${String(err)}`));
  child.unref();
}

