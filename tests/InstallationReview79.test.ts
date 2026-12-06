import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import Hashing from '../src/core/shared/Hashing';
import SourceResolver from '../src/core/source/SourceResolver';
import InstallationInventory from '../src/core/sync/InstallationInventory';
import InstallationRestoreService from '../src/core/sync/InstallationRestoreService';
import InstallationStateStore from '../src/core/sync/InstallationStateStore';
import { createTempDir } from './helpers';
import { createRestoreFixture, putRestoreFile, restoreHelper, restoreShared, restoreSource } from './fixtures/installationRestore';

describe('installation review 79 regressions', () => {
    let root: string;
    let fixture: ReturnType<typeof createRestoreFixture>;
    beforeEach(() => {
        root = createTempDir();
        fixture = createRestoreFixture(root, { agents: ['codex'] });
        vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(() => fixture.resolved);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const manager = (): ReturnType<typeof createManager> => createManager({ cwd: fixture.workspace });
    const store = (): InstallationStateStore => new InstallationStateStore({ root: fixture.workspace, manifestPath: 'skills.json', lockPath: 'skills.lock.json' });

    test('F1 retains the legacy v6 hash for mixed-case paths', () => {
        const skill = path.join(root, 'skill');
        putRestoreFile(skill, 'SKILL.md', 'skill');
        putRestoreFile(skill, 'helper.txt', 'helper');
        const hash = Hashing.hashDirectory(skill);
        expect(hash?.files.map(file => file.path)).toEqual(['helper.txt', 'SKILL.md']);
        // Golden digest from the previous v6 producer, before portable inventory changes.
        expect(hash?.treeSha256).toBe('441be1be2c895cc300c87fd7d1c5069483488c9f661a8a81f7116b4248d9b36d');
    });

    test('F2 reads a historical locale-ordered baseline in another locale', async () => {
        const hash = fixture.a.sources[restoreSource].skillEntries[0].hash;
        if (!hash) {
            throw new Error('Missing fixture hash.');
        }
        for (const name of ['ä.txt', 'z.txt']) {
            putRestoreFile(fixture.workspace, `.agents/skills/alpha/${name}`, name);
            hash.files.push({ path: name, sha256: Hashing.sha256Buffer(Buffer.from(name)) });
        }
        hash.files.sort((left, right) => left.path.localeCompare(right.path, 'en-US'));
        hash.treeSha256 = Hashing.hashOrderedFileEntries(hash.files);
        fixture.activate(fixture.a);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
        const stateStore = store();
        const state = JSON.parse(fs.readFileSync(stateStore.filePath, 'utf8')) as { files: { path: string; owners: string[]; sources: unknown[] }[] };
        state.files.sort((left, right) => left.path.localeCompare(right.path, 'en-US'));
        state.files.forEach((file) => {
            file.owners.reverse();
            file.sources.reverse();
        });
        fs.writeFileSync(stateStore.filePath, JSON.stringify(state));
        const original = fs.readFileSync(stateStore.filePath);
        const identity = (await manager().runCheckInstallation()).targetIdentity;
        for (const locale of ['en_US', 'sv_SE']) {
            const child = spawnSync(process.execPath, ['--no-warnings', '--loader', './tests/fixtures/typescript-loader.mjs', '--input-type=module', '-e', `
                import { createManager } from './src/index.ts';
                const api = createManager({ cwd: process.argv[1] });
                const check = await api.runCheckInstallation();
                const restore = await api.runRestoreInstallation();
                console.log(JSON.stringify({ locale: new Intl.Collator().resolvedOptions().locale, check, restore }));
            `, fixture.workspace], { cwd: process.cwd(), env: { ...process.env, LANG: `${locale}.UTF-8`, LC_ALL: `${locale}.UTF-8` }, encoding: 'utf8', timeout: 15000 });
            expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: '' });
            expect(JSON.parse(child.stdout)).toMatchObject({
                locale: locale.replace('_', '-'),
                check: { status: 'compliant', targetIdentity: identity },
                restore: { status: 'completed', targetIdentity: identity },
            });
            fs.writeFileSync(stateStore.filePath, original);
        }
        // Sorting is compatibility, not permission to drop duplicate inventory evidence.
        state.files.push(state.files[0]);
        fs.writeFileSync(stateStore.filePath, JSON.stringify(state));
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'invalid-installation-state' }] });
    }, 40000);

    test('F2 compares source provenance independently of its persisted order', () => {
        const file = InstallationInventory.fromLock(fixture.workspace, fixture.a).files[0];
        const sources = [...file.sources, { ...file.sources[0], sourcePath: 'another/path' }];
        expect(InstallationInventory.serializeFiles([{ ...file, sources }]))
            .toBe(InstallationInventory.serializeFiles([{ ...file, sources: [...sources].reverse() }]));
        expect(InstallationInventory.serializeFiles([{ ...file, sources }]))
            .not.toBe(InstallationInventory.serializeFiles([{ ...file, sources: [sources[0]] }]));
    });

    test('F3 rejects cross-source shared owners in both target and historical locks', async () => {
        const invalid = structuredClone(fixture.a);
        const meta = invalid.sources[restoreSource];
        const beta = { ...meta.skillEntries[0], name: 'Beta', sourcePath: '.agents/skills/beta' };
        invalid.sources.other = { ...meta, skillEntries: [beta], subagentEntries: [], pluginEntries: [], sharedEntries: [{
            sourcePath: restoreShared, targetPath: restoreShared, hash: { sha256: Hashing.sha256File(path.join(fixture.workspace, restoreShared)), executable: true }, owners: ['skill:Beta'],
        }] };
        const inputs = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)));
        fs.writeFileSync(path.join(fixture.workspace, 'skills.lock.json'), JSON.stringify(invalid));
        const manifest = JSON.parse(inputs[0].toString()) as { sources: unknown[] };
        manifest.sources.push({ source: 'other', skills: ['Beta'], subagents: false });
        fs.writeFileSync(path.join(fixture.workspace, 'skills.json'), JSON.stringify(manifest));
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'ownership-conflict', path: restoreShared }] });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'ownership-conflict', path: restoreShared }] });
        ['skills.json', 'skills.lock.json'].forEach((file, index) => {
            fs.writeFileSync(path.join(fixture.workspace, file), inputs[index]);
        });
        expect(await manager().runRestoreInstallation({ previousLock: invalid })).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'ownership-conflict', path: restoreShared }] });
        expect(fs.existsSync(store().filePath)).toBe(false);
    });

    test('F4 never reads unreadable extra bytes during check, bootstrap or repair', async () => {
        const extra = '.agents/skills/alpha/user-only.txt';
        const absolute = path.join(fixture.workspace, extra);
        putRestoreFile(fixture.workspace, extra, 'private user bytes', 0o000);
        const read = fs.readFileSync;
        const forbiddenRead = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
            if (file === absolute) {
                throw Object.assign(new Error('Unmanaged content must not be read'), { code: 'EACCES' });
            }
            return Reflect.apply(read, fs, [file, ...args]) as Buffer | string;
        }) as typeof fs.readFileSync);
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant', unmanagedExtras: [extra] });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', unmanagedExtras: [extra] });
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', unmanagedExtras: [extra] });
        expect(forbiddenRead.mock.calls.some(([file]) => file === absolute)).toBe(false);
        forbiddenRead.mockRestore();
        fs.chmodSync(absolute, 0o600);
        expect(fs.readFileSync(absolute, 'utf8')).toBe('private user bytes');
    });

    test.each([true, false])('F5 reports pending=%s when initialization rejects malformed JSON', async (pending) => {
        const stateStore = store();
        if (pending) {
            stateStore.prepare({ schemaVersion: 1, operationId: randomUUID(), configurationHashes: stateStore.configurationHashes(), targetLock: fixture.a, baselineLock: null });
        }
        fs.writeFileSync(path.join(fixture.workspace, 'skills.json'), '{broken');
        const intent = pending ? fs.readFileSync(stateStore.pendingPath) : null;
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'error', recoveryPending: pending, errors: [{ code: 'invalid-input' }] });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', recoveryPending: pending, changes: [], baselineWritten: false, errors: [{ code: 'invalid-input' }] });
        if (intent) {
            expect(fs.readFileSync(stateStore.pendingPath)).toEqual(intent);
        }
        else {
            expect(fs.existsSync(stateStore.pendingPath)).toBe(false);
        }
    });

    test('F6 reports an unsafe state parent as preflight error with unknown intent state', async () => {
        putRestoreFile(fixture.workspace, 'var', 'ordinary user file');
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', recoveryPending: null, baselineWritten: false, changes: [], errors: [{ code: 'unsafe-path' }] });
        expect(fs.readFileSync(path.join(fixture.workspace, 'var'), 'utf8')).toBe('ordinary user file');
    });

    test('F6 keeps service preflight failures separate from partial transactions', () => {
        const stateStore = store();
        const runtime = { root: fixture.workspace, store: stateStore, rawLock: fixture.a, configurationHashes: stateStore.configurationHashes() };
        putRestoreFile(fixture.workspace, 'var', 'ordinary user file');
        expect(new InstallationRestoreService(runtime).restore()).toMatchObject({ status: 'error', recoveryPending: null, baselineWritten: false, changes: [], errors: [{ code: 'unsafe-path' }] });
    });
});
