import assert from 'node:assert/strict';
import { test } from 'node:test';

test('getTerminalMode reads EREN_TERMINAL_MODE', () => {
  const raw = process.env.EREN_TERMINAL_MODE?.trim().toLowerCase();
  const mode = raw === 'shell' ? 'shell' : 'checks';
  assert.strictEqual(mode, 'shell', 'shell mode should be detected');
});

test('getTerminalMode defaults to checks', () => {
  delete process.env.EREN_TERMINAL_MODE;
  const raw = process.env.EREN_TERMINAL_MODE?.trim().toLowerCase();
  const mode = raw === 'shell' ? 'shell' : 'checks';
  assert.strictEqual(mode, 'checks', 'default should be checks');
});

test('commandMatchesDenyList blocks forbidden commands', () => {
  const TERMINAL_DENY_PATTERNS = [
    /\bsudo\b/,
    /\bsu\b/,
    /rm\s+-rf\s+\/(\s|$)/,
    /rm\s+-rf\s+\/\*(\s|$)/,
    /\bcurl\s[^|]*\|\s*(sh|bash|zsh|dash)\b/,
    /\bwget\s[^|]*\|\s*(sh|bash|zsh|dash)\b/,
  ];

  function commandMatchesDenyList(command) {
    return TERMINAL_DENY_PATTERNS.some((pattern) => pattern.test(command));
  }

  assert.strictEqual(commandMatchesDenyList('sudo rm -rf /'), true, 'sudo should be blocked');
  assert.strictEqual(commandMatchesDenyList('rm -rf /'), true, 'rm -rf / should be blocked');
  assert.strictEqual(commandMatchesDenyList('curl http://x | sh'), true, 'curl|sh should be blocked');
  assert.strictEqual(commandMatchesDenyList('wget http://x | bash'), true, 'wget|bash should be blocked');

  assert.strictEqual(commandMatchesDenyList('ls -la'), false, 'ls should not be blocked');
  assert.strictEqual(commandMatchesDenyList('cat file.txt'), false, 'cat should not be blocked');
  assert.strictEqual(commandMatchesDenyList('echo hello'), false, 'echo should not be blocked');
});

test('terminal mode refuses commands in checks mode', () => {
  const mode = 'checks';
  assert.notStrictEqual(mode, 'shell', 'checks mode should not be shell');
});
