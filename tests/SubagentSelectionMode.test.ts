import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import GitRunner from '../src/core/git/GitRunner';
import InstallationLockReader from '../src/core/manifest/InstallationLockReader';
import LockNormalizer from '../src/core/manifest/LockNormalizer';
import ManifestStore from '../src/core/manifest/ManifestStore';
import { lockSourcesFromDiscovered } from '../src/core/manifest/lockMappers';
import Hashing from '../src/core/shared/Hashing';
import SourceResolver from '../src/core/source/SourceResolver';
import type { DiscoveredSourceMeta, LockData } from '../src/core/types';
import { createSubagentSourceRepository } from './fixtures/subagentSource';
import { createTempDir, readJson, writeJson } from './helpers';

const source = 'local/subagents';
const target = '.opencode/agents/reviewer.md';
const content = '# Reviewer\n';

function makeLock(mode?: 'all' | 'explicit'): LockData {
    return {
        schemaVersion: 6,
        agents: [],
        subagents: ['opencode'],
        sources: { [source]: {
            mode: 'explicit',
            ...(mode ? { subagentMode: mode } : {}),
            listedAt: null,
            skillEntries: [],
            subagentEntries: [{ name: 'reviewer', sourcePath: '.opencode/agent/reviewer.md', targetPath: target, sharedFiles: [], hash: { sha256: Hashing.sha256Buffer(Buffer.from(content)), executable: false } }],
            sharedEntries: [],
            resolved: { requestedRef: null, defaultBranch: 'main', resolvedRef: 'main', resolvedCommit: 'a'.repeat(40), subpath: null, resolvedAt: null },
        } },
    };
}

function manifest(selection: boolean | string[]): unknown {
    return { schemaVersion: 2, agents: [], subagents: ['opencode'], sources: [{ source, skills: false, subagents: selection }] };
}

function discovered(mode?: DiscoveredSourceMeta['subagentMode']): DiscoveredSourceMeta {
    return {
        mode: 'explicit',
        ...(mode ? { subagentMode: mode } : {}),
        listedAt: '2026-12-05T00:00:00.000Z',
        skills: [], skillEntries: [], sharedFileHashes: [], missingRequested: [],
        resolved: makeLock().sources[source].resolved,
    };
}

function snapshot(root: string): unknown[] {
    return fs.readdirSync(root).sort().flatMap((name) => {
        const absolute = path.join(root, name);
        const stat = fs.lstatSync(absolute);
        const record = { path: absolute, mode: stat.mode, content: stat.isFile() ? fs.readFileSync(absolute).toString('hex') : null };
        return stat.isDirectory() ? [record, ...snapshot(absolute)] : [record];
    });
}

function forbidden(): never {
    throw new Error('Offline inspection attempted a write or source operation.');
}

describe('subagent selection provenance', () => {
    let root: string;
    beforeEach(() => {
        root = createTempDir();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const observedModes = ['all', 'explicit', 'none'] as const;
    observedModes.forEach((mode) => {
        test(`persists observed ${mode} through mapping, v6 serialization and reload`, () => {
            const sources = lockSourcesFromDiscovered({ [source]: discovered(mode) }, {});
            const expected = mode === 'none' ? 'explicit' : mode;
            expect(sources[source].subagentMode).toBe(expected);
            const store = new ManifestStore({ manifestPath: path.join(root, 'skills.json'), lockPath: path.join(root, 'skills.lock.json') });
            store.writeLock({ agents: [], subagents: ['opencode'], sources });
            expect(readJson(store.lockPath)).toMatchObject({ schemaVersion: 6, sources: { [source]: { subagentMode: expected } } });
            expect(store.loadLock().sources[source].subagentMode).toBe(expected);
        });
    });

    test('does not infer an omitted selection mode from discovered entries', () => {
        expect(lockSourcesFromDiscovered({ [source]: discovered() }, {})[source]).not.toHaveProperty('subagentMode');
    });

    [5, 6].forEach((version) => {
        test(`retains unknown selection mode when reading and serializing old v${String(version)}`, () => {
            const raw = makeLock();
            raw.schemaVersion = version;
            raw.subagents = version === 5 ? [] : ['opencode'];
            if (version === 5) {
                delete raw.sources[source].sharedEntries;
                delete raw.sources[source].subagentEntries;
            }
            const normalizer = new LockNormalizer({ lockFileName: 'skills.lock.json' });
            const normalized = normalizer.normalize(raw);
            expect(normalized.sources[source]).not.toHaveProperty('subagentMode');
            expect(normalizer.toV6Sources(normalized.sources)[source]).not.toHaveProperty('subagentMode');
            const store = new ManifestStore({ manifestPath: path.join(root, 'skills.json'), lockPath: path.join(root, 'skills.lock.json') });
            writeJson(store.lockPath, raw);
            const before = fs.readFileSync(store.lockPath, 'utf8');
            expect(store.loadLock().sources[source]).not.toHaveProperty('subagentMode');
            expect(new InstallationLockReader().readLock(raw).sources[source]).not.toHaveProperty('subagentMode');
            expect(fs.readFileSync(store.lockPath, 'utf8')).toBe(before);
            store.writeLock({ agents: normalized.agents, subagents: normalized.subagents, sources: normalized.sources });
            expect((readJson(store.lockPath) as LockData).sources[source]).not.toHaveProperty('subagentMode');
        });
    });

    const invalidModes: unknown[] = ['none', 'ALL', '', null, false, 1, [], {}];
    invalidModes.forEach((mode, index) => {
        test(`rejects invalid recorded mode ${String(index + 1)} before normalization can erase it`, async () => {
            const lock = makeLock();
            const raw = { ...lock, sources: { [source]: { ...lock.sources[source], subagentMode: mode } } };
            expect(() => new LockNormalizer({ lockFileName: 'skills.lock.json' }).normalize(raw)).toThrow('subagentMode');
            writeJson(path.join(root, 'skills.json'), manifest(true));
            writeJson(path.join(root, 'skills.lock.json'), raw);
            const before = snapshot(root);
            expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'invalid-lock' }] });
            expect(snapshot(root)).toEqual(before);
        });
    });

    test('does not treat a v5 field as valid subagent selection evidence', () => {
        const lock = makeLock('all');
        lock.schemaVersion = 5;
        lock.subagents = [];
        expect(() => new InstallationLockReader().readLock(lock)).toThrow('Subagent selection mode');
    });

    const comparisons = [
        { mode: 'all', selection: true, status: 'compliant', code: null },
        { mode: 'explicit', selection: ['reviewer'], status: 'compliant', code: null },
        { mode: 'explicit', selection: true, status: 'error', code: 'selection-mismatch' },
        { mode: 'all', selection: ['reviewer'], status: 'error', code: 'selection-mismatch' },
        { mode: 'all', selection: false, status: 'error', code: 'selection-mismatch' },
    ] as const;
    comparisons.forEach(({ mode, selection, status, code }, index) => {
        test(`compares recorded selection offline even when effective names are unchanged (${String(index + 1)})`, async () => {
            fs.mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
            fs.writeFileSync(path.join(root, target), content);
            fs.chmodSync(path.join(root, target), 0o644);
            writeJson(path.join(root, 'skills.json'), manifest(typeof selection === 'boolean' ? selection : [...selection]));
            writeJson(path.join(root, 'skills.lock.json'), makeLock(mode));
            const before = snapshot(root);
            const resolver = vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(forbidden);
            const git = vi.spyOn(GitRunner.prototype, 'run').mockImplementation(forbidden);
            const writes = [vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs, 'mkdirSync'), vi.spyOn(fs, 'chmodSync'), vi.spyOn(fs, 'rmSync')];
            const result = await createManager({ cwd: root }).runCheckInstallation();
            expect(result.status).toBe(status);
            expect(result.errors).toEqual(code ? [expect.objectContaining({ code })] : []);
            expect(snapshot(root)).toEqual(before);
            [resolver, git, ...writes].forEach((spy) => {
                expect(spy).not.toHaveBeenCalled();
            });
        });
    });

    test('accepts proven empty all selection and explicit none without creating targets', async () => {
        const lock = makeLock('all');
        lock.sources[source].subagentEntries = [];
        writeJson(path.join(root, 'skills.json'), manifest(true));
        writeJson(path.join(root, 'skills.lock.json'), lock);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant', paths: [] });
        lock.sources[source].subagentMode = 'explicit';
        writeJson(path.join(root, 'skills.json'), manifest(false));
        writeJson(path.join(root, 'skills.lock.json'), lock);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant', paths: [] });
        expect(fs.existsSync(path.join(root, '.opencode'))).toBe(false);
    });

    const syncCases = [
        { selection: true, expected: 'all', version: 5 },
        { selection: ['reviewer'], expected: 'explicit', version: 6 },
        { selection: false, expected: 'explicit', version: 6 },
    ] as const;
    syncCases.forEach(({ selection, expected, version }, index) => {
        test(`records selection only after successful public update, not legacy locked sync (${String(index + 1)})`, async () => {
            const sourceDir = path.join(root, 'source');
            const workspace = path.join(root, 'workspace');
            createSubagentSourceRepository(sourceDir);
            fs.mkdirSync(workspace);
            const manifestPath = path.join(workspace, 'skills.json');
            const lockPath = path.join(workspace, 'skills.lock.json');
            writeJson(manifestPath, manifest(typeof selection === 'boolean' ? selection : [...selection]));
            writeJson(lockPath, { schemaVersion: version, agents: [], sources: {} });
            const resolver = vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue({ ok: true, handler: 'github', provider: 'github', url: sourceDir, ref: null, subpath: null, webUrl: sourceDir });
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed', lockWritten: true });
            const lock = readJson(lockPath) as LockData;
            expect(lock).toMatchObject({ schemaVersion: 6, sources: { [source]: { subagentMode: expected } } });
            expect(lock.sources[source].subagentEntries).toHaveLength(selection === false ? 0 : 1);
            const recorded = fs.readFileSync(lockPath, 'utf8');
            expect(await manager.runSync()).toMatchObject({ status: 'completed', lockWritten: false });
            expect(fs.readFileSync(lockPath, 'utf8')).toBe(recorded);

            // A legacy v6 lock has entries but no evidence of the original selection mode.
            delete lock.sources[source].subagentMode;
            writeJson(lockPath, lock);
            const legacy = fs.readFileSync(lockPath, 'utf8');
            expect(await manager.runSync()).toMatchObject({ status: 'completed', lockWritten: false });
            expect(fs.readFileSync(lockPath, 'utf8')).toBe(legacy);
            expect(await manager.runCheckInstallation()).toMatchObject({ status: selection === true ? 'error' : 'compliant' });
            expect((readJson(lockPath) as LockData).sources[source]).not.toHaveProperty('subagentMode');
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed', lockWritten: true });
            expect((readJson(lockPath) as LockData).sources[source].subagentMode).toBe(expected);

            fs.rmSync(sourceDir, { recursive: true, force: true });
            resolver.mockImplementation(forbidden);
            const git = vi.spyOn(GitRunner.prototype, 'run').mockImplementation(forbidden);
            const before = snapshot(workspace);
            expect(await manager.runCheckInstallation()).toMatchObject({ status: 'compliant', exitCode: 0 });
            expect(snapshot(workspace)).toEqual(before);
            expect(git).not.toHaveBeenCalled();
        }, 30000);
    });

    test('does not publish selection metadata when source discovery fails during update', async () => {
        const sourceDir = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        createSubagentSourceRepository(sourceDir);
        fs.mkdirSync(workspace);
        const lockPath = path.join(workspace, 'skills.lock.json');
        writeJson(path.join(workspace, 'skills.json'), manifest(['not-in-source']));
        writeJson(lockPath, { schemaVersion: 6, agents: [], subagents: [], sources: {} });
        const before = snapshot(workspace);
        vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue({ ok: true, handler: 'github', provider: 'github', url: sourceDir, ref: null, subpath: null, webUrl: sourceDir });
        expect(await createManager({ cwd: workspace }).runSync({ update: true })).toMatchObject({ status: 'error', exitCode: 1 });
        expect(snapshot(workspace)).toEqual(before);
    });
});
