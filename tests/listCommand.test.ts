import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { main } from '../src/bin';
import Hashing from '../src/core/shared/Hashing';
import type { LockSourceMeta } from '../src/core/types';
import { createTempDir, writeJson } from './helpers';

function lockedSource(mode: 'explicit' | 'all', names: string[]): LockSourceMeta {
    const files = [{ path: 'SKILL.md', sha256: 'b'.repeat(64) }];
    return {
        mode,
        listedAt: null,
        resolved: { requestedRef: null, defaultBranch: null, resolvedRef: null, resolvedCommit: 'a'.repeat(40), subpath: null, resolvedAt: null },
        skillEntries: names.map(name => ({
            name,
            sourcePath: `skills/${name}`,
            sharedFiles: [],
            hash: { files, treeSha256: Hashing.hashFileEntries(files) },
        })),
    };
}

describe('lsm list', () => {
    let root: string;
    let stdout: string;
    let stderr: string;
    const agents = ['codex'];
    const manifest = {
        schemaVersion: 2,
        agents,
        sources: [{ source: 'org/first', skills: ['zulu'] }, { source: 'org/second', skills: true }],
    };
    const lock = {
        schemaVersion: 6,
        agents,
        sources: {
            'org/first': lockedSource('explicit', ['zulu']),
            'org/second': lockedSource('all', ['beta', 'alpha']),
        },
    };

    beforeEach(() => {
        root = createTempDir();
        stdout = '';
        stderr = '';
        vi.spyOn(process, 'cwd').mockReturnValue(root);
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stdout += String(chunk);
            return true;
        });
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
            stderr += String(chunk);
            return true;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('lists explicit and all selections without an installation or project writes', async () => {
        writeJson(path.join(root, 'skills.json'), manifest);
        writeJson(path.join(root, 'skills.lock.json'), lock);
        const writes = vi.spyOn(fs, 'writeFileSync');
        expect(await main(['list', '--json'])).toBe(0);
        expect(stdout).toBe('["alpha","beta","zulu"]\n');
        expect(stderr).toBe('');
        expect(writes).not.toHaveBeenCalled();
        expect(fs.readdirSync(root).sort()).toEqual(['skills.json', 'skills.lock.json']);
    });

    test('prints one name per line with custom configuration paths', async () => {
        writeJson(path.join(root, 'manifest.json'), manifest);
        writeJson(path.join(root, 'lock.json'), lock);
        expect(await main(['list', '--manifest', 'manifest.json', '--lock', 'lock.json'])).toBe(0);
        expect(stdout).toBe('alpha\nbeta\nzulu\n');
    });

    test('escapes line breaks in text and preserves the original name in JSON', async () => {
        const name = 'one\r\ntwo\nthree\rfour';
        const source = lockedSource('all', ['example']);
        source.skillEntries[0].name = name;
        writeJson(path.join(root, 'skills.json'), { ...manifest, sources: [{ source: 'org/second', skills: true }] });
        writeJson(path.join(root, 'skills.lock.json'), { ...lock, sources: { 'org/second': source } });

        expect(await main(['list'])).toBe(0);
        expect(stdout).toBe('one\\r\\ntwo\\nthree\\rfour\n');

        stdout = '';
        expect(await main(['list', '--json'])).toBe(0);
        expect(JSON.parse(stdout)).toEqual([name]);
        expect(stderr).toBe('');
    });

    test('returns an empty JSON array for a valid empty selection', async () => {
        writeJson(path.join(root, 'skills.json'), { ...manifest, sources: [] });
        writeJson(path.join(root, 'skills.lock.json'), { ...lock, sources: {} });
        expect(await main(['list', '--json'])).toBe(0);
        expect(stdout).toBe('[]\n');
    });

    test.each(['missing manifest', 'missing lock', 'invalid JSON', 'stale selection'])('fails without stdout or setup for %s', async (scenario) => {
        if (scenario !== 'missing manifest') {
            writeJson(path.join(root, 'skills.json'), manifest);
        }
        if (scenario === 'invalid JSON') {
            fs.writeFileSync(path.join(root, 'skills.lock.json'), '{');
        }
        if (scenario === 'stale selection') {
            writeJson(path.join(root, 'skills.lock.json'), {
                ...lock, sources: { ...lock.sources, 'org/first': lockedSource('explicit', ['other']) },
            });
        }
        const before = fs.readdirSync(root);
        expect(await main(['list', '--json'])).toBe(1);
        expect(stdout).toBe('');
        expect(stderr).toContain('Error:');
        expect(fs.readdirSync(root)).toEqual(before);
    });
});
