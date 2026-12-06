import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import GitRunner from '../src/core/git/GitRunner';
import SourceResolver from '../src/core/source/SourceResolver';
import InstallationLockReader from '../src/core/manifest/InstallationLockReader';
import LockNormalizer from '../src/core/manifest/LockNormalizer';
import InstallationStateStore from '../src/core/sync/InstallationStateStore';
import ManagedFileSynchronizer from '../src/core/sync/ManagedFileSynchronizer';
import ManagedFileTransaction from '../src/core/sync/ManagedFileTransaction';
import Hashing from '../src/core/shared/Hashing';
import type { LockData } from '../src/core/types';
import { createTempDir } from './helpers';
import { createRestoreFixture, putRestoreFile, restoreAgent, restoreHelper, restoreObsolete, restorePlugin, restoreShared, restoreSkill, restoreSource } from './fixtures/installationRestore';

describe('installation review regressions F1-F17', () => {
    let root: string;
    let fixture: ReturnType<typeof createRestoreFixture>;
    beforeEach(() => {
        root = createTempDir();
        fixture = createRestoreFixture(root);
        vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(() => fixture.resolved);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const manager = (): ReturnType<typeof createManager> => createManager({ cwd: fixture.workspace });
    const store = (): InstallationStateStore => new InstallationStateStore({ root: fixture.workspace, manifestPath: 'skills.json', lockPath: 'skills.lock.json' });
    const bootstrap = async (): Promise<Buffer> => {
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
        return fs.readFileSync(store().filePath);
    };
    const git = (args: string[]): void => {
        const result = new GitRunner().run(fixture.source, args);
        if (!result.ok) {
            throw new Error(result.stderr || result.stdout);
        }
    };

    test.each([restoreHelper, restoreObsolete])('F1 protects an edit before plan construction at %s', async (relative) => {
        const old = await bootstrap();
        fixture.activate(fixture.b);
        const descriptor = Object.getOwnPropertyDescriptor(ManagedFileSynchronizer.prototype, 'planGuarded');
        const plan = descriptor?.value as ManagedFileSynchronizer['planGuarded'];
        vi.spyOn(ManagedFileSynchronizer.prototype, 'planGuarded').mockImplementation(function (this: ManagedFileSynchronizer, ...args) {
            putRestoreFile(fixture.workspace, relative, 'edit between inspection and planning');
            return plan.apply(this, args);
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', baselineWritten: false, changes: [], errors: [{ code: 'concurrent-change' }] });
        expect(fs.readFileSync(path.join(fixture.workspace, relative), 'utf8')).toBe('edit between inspection and planning');
        expect(fs.readFileSync(store().filePath)).toEqual(old);
    });

    test('F2 rejects an omitted all-subagent inventory without deleting the installed agent', async () => {
        const old = await bootstrap();
        fixture.b.sources[restoreSource].subagentMode = 'all';
        delete fixture.b.sources[restoreSource].subagentEntries;
        fixture.activate(fixture.b);
        const manifest = JSON.parse(fs.readFileSync(path.join(fixture.workspace, 'skills.json'), 'utf8')) as { sources: { subagents: boolean }[] };
        manifest.sources[0].subagents = true;
        fs.writeFileSync(path.join(fixture.workspace, 'skills.json'), JSON.stringify(manifest));
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'invalid-lock' }] });
        expect(fs.readFileSync(path.join(fixture.workspace, restoreAgent), 'utf8')).toBe('A agent\n');
        expect(fs.readFileSync(store().filePath)).toEqual(old);
        fixture.b.sources[restoreSource].subagentEntries = [];
        expect(() => new InstallationLockReader().readLock(fixture.b)).not.toThrow();
    });

    test.each(['renamed.md', 'other/advisor.md'])('F3 rejects a historical target with a different relative path %s', async (relative) => {
        const candidate = structuredClone(fixture.a);
        const entry = candidate.sources[restoreSource].subagentEntries?.[0];
        if (!entry) {
            throw new Error('Missing fixture agent.');
        }
        entry.targetPath = `.opencode/agents/${relative}`;
        putRestoreFile(fixture.workspace, entry.targetPath, 'A agent\n');
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation({ previousLock: candidate })).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'unsafe-path' }] });
        expect(fs.readFileSync(path.join(fixture.workspace, entry.targetPath), 'utf8')).toBe('A agent\n');
    });

    test.each([{ agents: [] }, { agents: ['codex'] }])('F4/F5 restores a public sync from a monorepo with skill targets $agents', async ({ agents }) => {
        const bundle = path.join(fixture.source, 'bundle');
        fs.mkdirSync(bundle);
        fs.renameSync(path.join(fixture.source, '.agents'), path.join(bundle, '.agents'));
        fs.renameSync(path.join(fixture.source, '.opencode'), path.join(bundle, '.opencode'));
        putRestoreFile(bundle, restoreSkill, '---\nname: Alpha\ndescription: Fixture\nshared_files:\n  - _shared/common.sh\n---\n# Alpha\n');
        putRestoreFile(bundle, '.opencode/agent/advisor.md.lsm.yaml', `schema_version: 1\nshared_files:\n  - ${restoreShared}\n`);
        git(['add', '.']);
        git(['commit', '-m', 'monorepo']);
        const consumer = path.join(root, 'consumer');
        fs.mkdirSync(consumer);
        const source = 'local/locked@main/bundle';
        fs.writeFileSync(path.join(consumer, 'skills.json'), JSON.stringify({ schemaVersion: 2, agents, subagents: ['opencode'], sources: [{ source, skills: true, subagents: true }] }));
        vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue({ ...fixture.resolved, subpath: 'bundle' });
        const api = createManager({ cwd: consumer });
        expect(await api.runSync({ update: true })).toMatchObject({ status: 'completed' });
        expect(await api.runCheckInstallation()).toMatchObject({ status: 'compliant' });
        expect(await api.runRestoreInstallation()).toMatchObject({ status: 'completed' });
        const deleted = [restoreAgent, restorePlugin, restoreShared, ...(agents.length > 0 ? [restoreHelper] : [])];
        deleted.forEach((relative) => {
            fs.unlinkSync(path.join(consumer, relative));
        });
        expect(await api.runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
        deleted.forEach((relative) => {
            expect(fs.lstatSync(path.join(consumer, relative)).isFile()).toBe(true);
        });
    });

    test('F5 validates only active shared owners when skills and subagents declare the same path', async () => {
        fixture.a.agents = [];
        const shared = fixture.a.sources[restoreSource].sharedEntries?.[0];
        if (!shared) {
            throw new Error('Missing shared entry.');
        }
        shared.owners = ['subagent:Advisor'];
        fixture.activate(fixture.a);
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant' });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
    });

    test('F6 preserves exact private executable modes when the lock has no mode expectation', async () => {
        fs.chmodSync(path.join(fixture.workspace, restoreHelper), 0o700);
        await bootstrap();
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
        expect(fs.statSync(path.join(fixture.workspace, restoreHelper)).mode & 0o7777).toBe(0o700);
    });

    test('F6 new regular and executable files respect a restrictive umask', async () => {
        const mask = process.umask(0o077);
        try {
            await bootstrap();
            fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
            fs.unlinkSync(path.join(fixture.workspace, restoreShared));
            expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
            expect(fs.statSync(path.join(fixture.workspace, restoreHelper)).mode & 0o777).toBe(0o600);
            expect(fs.statSync(path.join(fixture.workspace, restoreShared)).mode & 0o777).toBe(0o700);
        }
        finally {
            process.umask(mask);
        }
    });

    test('F7 rollback restores private nested directory permissions after directory-to-file replacement', () => {
        putRestoreFile(root, 'shape/nested/owned', 'old');
        fs.chmodSync(path.join(root, 'shape'), 0o700);
        fs.chmodSync(path.join(root, 'shape/nested'), 0o750);
        const plan = ManagedFileTransaction.plan(root, [{ targetPath: 'shape', content: Buffer.from('new'), executable: null, sourceExecutable: false }], ['shape/nested/owned']);
        const transaction = new ManagedFileTransaction(root, root, 'directory-rollback');
        transaction.apply(plan, () => { /* No configuration in this focused transaction. */ });
        expect(transaction.rollback()).toBe(true);
        expect(fs.statSync(path.join(root, 'shape')).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(root, 'shape/nested')).mode & 0o777).toBe(0o750);
        expect(fs.readFileSync(path.join(root, 'shape/nested/owned'), 'utf8')).toBe('old');
    });

    test('F8 detects cross-device recovery staging before the first deletion', () => {
        const staging = path.join(root, 'staging');
        fs.mkdirSync(staging);
        putRestoreFile(root, 'obsolete', 'old');
        const plan = ManagedFileTransaction.plan(root, [], ['obsolete']);
        const descriptor = Object.getOwnPropertyDescriptor(fs, 'lstatSync');
        const lstat = descriptor?.value as typeof fs.lstatSync;
        vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike) => {
            const stat = lstat(target);
            if (String(target) === staging) {
                Object.defineProperty(stat, 'dev', { value: stat.dev + 1 });
            }
            return stat;
        }) as typeof fs.lstatSync);
        const transaction = new ManagedFileTransaction(root, staging, 'cross-device');
        expect(() => {
            transaction.apply(plan, () => { /* No configuration in this focused transaction. */ });
        }).toThrow('same filesystem');
        expect(transaction.changes).toEqual([]);
        expect(fs.readFileSync(path.join(root, 'obsolete'), 'utf8')).toBe('old');
    });

    test('F9 rechecks configuration object types before recalculating hashes', () => {
        const state = store();
        fs.unlinkSync(path.join(fixture.workspace, 'skills.lock.json'));
        fs.mkdirSync(path.join(fixture.workspace, 'skills.lock.json'));
        expect(() => state.configurationHashes()).toThrow('regular file');
    });

    test('F10 does not open an unavailable source with no installed inventory', async () => {
        const empty = structuredClone(fixture.a.sources[restoreSource]);
        empty.skillEntries = [];
        empty.subagentEntries = [];
        empty.pluginEntries = [];
        empty.sharedEntries = [];
        fixture.a.sources['local/unavailable'] = empty;
        fixture.activate(fixture.a);
        const manifest = JSON.parse(fs.readFileSync(path.join(fixture.workspace, 'skills.json'), 'utf8')) as { sources: unknown[] };
        manifest.sources.push({ source: 'local/unavailable', skills: false, subagents: false });
        fs.writeFileSync(path.join(fixture.workspace, 'skills.json'), JSON.stringify(manifest));
        await bootstrap();
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        const resolver = vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation((source) => {
            if (source !== restoreSource) {
                throw new Error('Unneeded source is unavailable.');
            }
            return fixture.resolved;
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
        expect(resolver.mock.calls.map(([source]) => source)).toEqual([restoreSource]);
    });

    test('F11 preserves legacy producer order and accepts historical order during source verification', async () => {
        putRestoreFile(fixture.source, '.agents/skills/alpha/ä.txt', 'accent');
        putRestoreFile(fixture.source, '.agents/skills/alpha/z.txt', 'zed');
        git(['add', '.']);
        git(['commit', '-m', 'unicode inventory']);
        const consumer = path.join(root, 'unicode-consumer');
        fs.mkdirSync(consumer);
        fs.writeFileSync(path.join(consumer, 'skills.json'), JSON.stringify({ schemaVersion: 2, agents: ['codex'], sources: [{ source: restoreSource, skills: true }] }));
        const api = createManager({ cwd: consumer });
        expect(await api.runSync({ update: true })).toMatchObject({ status: 'completed' });
        const lockPath = path.join(consumer, 'skills.lock.json');
        const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockData;
        const hash = lock.sources[restoreSource].skillEntries[0].hash;
        if (!hash) {
            throw new Error('Missing fixture hash.');
        }
        expect(hash.files.map(file => file.path)).toEqual(hash.files.map(file => file.path).sort((left, right) => left.localeCompare(right)));
        expect(Hashing.hashOrderedFileEntries(hash.files)).toBe(hash.treeSha256);
        expect(Hashing.hashFileEntries([...hash.files].reverse())).toBe(Hashing.hashFileEntries(hash.files));
        hash.files.reverse();
        hash.treeSha256 = Hashing.hashOrderedFileEntries(hash.files);
        expect(new LockNormalizer({ lockFileName: 'skills.lock.json' }).toV6Sources(lock.sources)[restoreSource].skillEntries[0].hash?.files).toEqual(hash.files);
        fs.writeFileSync(lockPath, JSON.stringify(lock));
        expect(await api.runSync()).toMatchObject({ status: 'completed', lockWritten: false });
        expect(await api.runRestoreInstallation()).toMatchObject({ status: 'completed' });
        fs.unlinkSync(path.join(consumer, '.agents/skills/alpha/ä.txt'));
        expect(await api.runRestoreInstallation()).toMatchObject({ status: 'completed' });
        expect(fs.readFileSync(path.join(consumer, '.agents/skills/alpha/ä.txt'), 'utf8')).toBe('accent');
    });

    test('F12 accepts the same uppercase Markdown extension as public discovery', async () => {
        fs.renameSync(path.join(fixture.source, '.opencode/agent/advisor.md'), path.join(fixture.source, '.opencode/agent/advisor.MD'));
        git(['add', '.']);
        git(['commit', '-m', 'uppercase Markdown']);
        const consumer = path.join(root, 'uppercase-consumer');
        fs.mkdirSync(consumer);
        fs.writeFileSync(path.join(consumer, 'skills.json'), JSON.stringify({ schemaVersion: 2, agents: [], subagents: ['opencode'], sources: [{ source: restoreSource, skills: false, subagents: true }] }));
        const api = createManager({ cwd: consumer });
        expect(await api.runSync({ update: true })).toMatchObject({ status: 'completed' });
        expect(await api.runCheckInstallation()).toMatchObject({ status: 'compliant' });
        expect(await api.runRestoreInstallation()).toMatchObject({ status: 'completed' });
    });

    test.each(['main', 'abc123', 'a'.repeat(39), 'g'.repeat(40)])('F13 rejects unpinned object identifier %s for target and history', async (commit) => {
        const invalid = structuredClone(fixture.a);
        invalid.sources[restoreSource].resolved.resolvedCommit = commit;
        fixture.activate(invalid);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'invalid-lock' }] });
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation({ previousLock: invalid })).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'invalid-lock' }] });
    });

    test.each([40, 64])('F13 accepts a full %i-character Git object identifier', (length) => {
        fixture.a.sources[restoreSource].resolved.resolvedCommit = 'a'.repeat(length);
        expect(() => new InstallationLockReader().readLock(fixture.a)).not.toThrow();
    });

    test.each([false, true])('F14 reports actual intent presence when publication throws (published: %s)', async (published) => {
        await bootstrap();
        fixture.activate(fixture.b);
        const link = fs.linkSync.bind(fs);
        vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
            if (published) {
                link(from, to);
            }
            throw new Error('intent publication failure');
        });
        // Retain a successfully published intent so the error path must observe it.
        vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('cleanup unavailable');
        });
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'error', baselineWritten: false, recoveryPending: published, changes: [] });
        expect(fs.existsSync(store().pendingPath)).toBe(published);
    });

    test.each([false, true])('F14 reconciles intent removal even when cleanup throws afterward (committed: %s)', async (committed) => {
        await bootstrap();
        fixture.activate(fixture.b);
        if (!committed) {
            vi.spyOn(InstallationStateStore.prototype, 'promote').mockImplementation(() => {
                throw new Error('promotion failed');
            });
        }
        const descriptor = Object.getOwnPropertyDescriptor(InstallationStateStore.prototype, 'clearPending');
        const clear = descriptor?.value as InstallationStateStore['clearPending'];
        vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(function (this: InstallationStateStore, pending) {
            clear.call(this, pending);
            throw new Error('cleanup failed after removal');
        });
        const changes: unknown = committed ? expect.any(Array) : [];
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: committed ? 'completed' : 'error', baselineWritten: committed, recoveryPending: false, changes });
        expect(fs.existsSync(store().pendingPath)).toBe(false);
    });

    test('F15 preserves every blocking migration path in check and restore results', async () => {
        fixture.activate(fixture.b);
        putRestoreFile(fixture.workspace, restoreHelper, 'local helper');
        putRestoreFile(fixture.workspace, restoreAgent, 'local agent');
        for (const operation of ['runCheckInstallation', 'runRestoreInstallation'] as const) {
            const result = await manager()[operation]({ previousLock: fixture.a });
            expect(result).toMatchObject({ status: 'error', errors: [{ code: 'invalid-previous-lock' }] });
            expect(result.paths.filter(file => file.state === 'modified').map(file => file.path)).toEqual([restoreHelper, restoreAgent]);
        }
    });

    test('F16 reports sorted unmanaged skill extras without changing compliance or deleting them', async () => {
        putRestoreFile(fixture.workspace, '.agents/skills/alpha/z-local.txt', 'z');
        putRestoreFile(fixture.workspace, '.agents/skills/alpha/nested/a-local.txt', 'a');
        putRestoreFile(fixture.workspace, '.agents/skills/unmanaged/local.txt', 'outside managed trees');
        putRestoreFile(root, 'unmanaged-target/untouched.txt', 'external content');
        fs.symlinkSync(path.join(root, 'unmanaged-target'), path.join(fixture.workspace, '.agents/skills/alpha/link-local'));
        const extras = ['.agents/skills/alpha/link-local', '.agents/skills/alpha/nested/a-local.txt', '.agents/skills/alpha/z-local.txt'];
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant', unmanagedExtras: extras });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', unmanagedExtras: extras, changes: [] });
        extras.forEach((relative) => {
            expect(fs.existsSync(path.join(fixture.workspace, relative))).toBe(true);
        });
        expect(fs.readFileSync(path.join(root, 'unmanaged-target/untouched.txt'), 'utf8')).toBe('external content');
    });

    test('F17 creates fixture commits independently of inherited signing policy', () => {
        const script = `import { createRestoreFixture } from './tests/fixtures/installationRestore.ts'; createRestoreFixture(${JSON.stringify(path.join(root, 'signed-fixture'))});`;
        const child = spawnSync(process.execPath, ['--no-warnings', '--loader', './tests/fixtures/typescript-loader.mjs', '--input-type=module', '--eval', script], {
            cwd: process.cwd(), encoding: 'utf8', timeout: 10000,
            env: { ...process.env, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true', GIT_CONFIG_KEY_1: 'gpg.program', GIT_CONFIG_VALUE_1: '/nonexistent/fixture-signer' },
        });
        expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: '' });
    });
});
