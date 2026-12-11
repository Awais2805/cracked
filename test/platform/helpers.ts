import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../src/types.js';

export function tmpDir(prefix = 'cracked-test-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function write(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

export function fakeConfig(over: Partial<Config> & { homeDir: string; cwd: string }): Config {
  return {
    appName: 'cracked',
    version: '0.0.0-test',
    apiUrl: 'https://example.invalid',
    apiKey: 'test-key',
    stateDir: path.join(over.homeDir, 'agent'),
    model: 'abliterated-model-large-v2',
    smallModel: 'abliterated-model-large-flash',
    effort: 'high',
    models: [],
    settings: {},
    permissionMode: 'default',
    systemPromptFile: path.join(over.homeDir, 'CRACKED.md'),
    verbose: false,
    printMode: false,
    ...over,
  };
}
