import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import SourceResolver from '../src/core/source/SourceResolver';
import Hashing from '../src/core/shared/Hashing';
import InstallationInventory from '../src/core/sync/InstallationInventory';
import type { LockData } from '../src/core/types';
import { createTempDir } from './helpers';
import { createRestoreFixture, putRestoreFile, restoreHelper, restoreSnapshot, restoreSource, restoreSkill } from './fixtures/installationRestore';

describe('shared files inside managed skill trees', () => {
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

    function overlap(lock: LockData, member = restoreHelper): void {
        const meta = lock.sources[restoreSource];
        const skill = meta.skillEntries[0];
        const hash = skill.hash?.files.find(file => `${skill.sourcePath}/${file.path}` === member);
        if (!hash) {
            throw new Error('Expected an owned skill member.');
        }
        skill.sharedFiles.push(member);
        if (lock.schemaVersion === 5) {
            meta.sharedFileHashes?.push({ path: member, sha256: hash.sha256 });
        }
        else {
            meta.sharedEntries?.push({ sourcePath: member, targetPath: member, owners: ['skill:Alpha'], hash: { sha256: hash.sha256, executable: false } });
        }
    }

    test.each([5, 6])('inspects an overlapping member once and preserves its recorded mode in v%s', async (version) => {
        fixture = createRestoreFixture(path.join(root, 'versioned'), { version });
        overlap(fixture.a);
        fixture.activate(fixture.a);
        const before = restoreSnapshot(fixture.workspace);
        const files = InstallationInventory.fromLock(fixture.workspace, fixture.a).files.filter(file => file.path === restoreHelper);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatchObject({ kind: 'skill', executable: version === 5 ? null : false, owners: [`${restoreSource}#skill:Alpha`] });
        expect(await createManager({ cwd: fixture.workspace }).runCheckInstallation()).toMatchObject({ status: 'compliant' });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test.each([restoreHelper, restoreSkill])('restores overlapping %s across locks, repairs deletion and protects edits', async (member) => {
        overlap(fixture.a, member);
        overlap(fixture.b, member);
        fixture.activate(fixture.a);
        const manager = createManager({ cwd: fixture.workspace });
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'completed', changes: [] });
        fixture.activate(fixture.b);
        putRestoreFile(fixture.workspace, '.agents/skills/alpha/local.txt', 'Unmanaged extra');
        const config = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)));
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'completed' });
        const content = fs.readFileSync(path.join(fixture.workspace, member));
        expect(content.toString()).toContain('B');
        fs.unlinkSync(path.join(fixture.workspace, member));
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'completed' });
        expect(fs.readFileSync(path.join(fixture.workspace, member))).toEqual(content);
        putRestoreFile(fixture.workspace, member, 'Protected edit');
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
        expect(['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)))).toEqual(config);
        expect(fs.readFileSync(path.join(fixture.workspace, '.agents/skills/alpha/local.txt'), 'utf8')).toBe('Unmanaged extra');
    });

    test('retains shared owners from another skill in the same source', () => {
        overlap(fixture.a);
        const meta = fixture.a.sources[restoreSource];
        meta.skillEntries.push({ ...meta.skillEntries[0], name: 'Beta', sourcePath: '.agents/skills/beta', sharedFiles: [restoreHelper] });
        const shared = meta.sharedEntries?.find(entry => entry.sourcePath === restoreHelper);
        shared?.owners.push('skill:Beta');
        expect(InstallationInventory.fromLock(fixture.workspace, fixture.a).files.find(file => file.path === restoreHelper)?.owners).toEqual([
            `${restoreSource}#skill:Alpha`, `${restoreSource}#skill:Beta`,
        ]);
    });

    test('rejects a conflicting shared hash before any write', async () => {
        overlap(fixture.a);
        const shared = fixture.a.sources[restoreSource].sharedEntries?.find(entry => entry.sourcePath === restoreHelper);
        if (!shared) {
            throw new Error('Expected a shared member.');
        }
        shared.hash.sha256 = 'f'.repeat(64);
        fixture.activate(fixture.a);
        const before = restoreSnapshot(fixture.workspace);
        expect(await createManager({ cwd: fixture.workspace }).runRestoreInstallation()).toMatchObject({ status: 'error', changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('reports a mode-only edit to an overlapping v6 skill member', async () => {
        overlap(fixture.a);
        fixture.activate(fixture.a);
        const manager = createManager({ cwd: fixture.workspace });
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'completed', changes: [] });

        fs.chmodSync(path.join(fixture.workspace, restoreHelper), 0o744);
        const check = await manager.runCheckInstallation();
        expect(check.status).toBe('conflict');
        expect(check.paths.find(file => file.path === restoreHelper)?.state).toBe('modified');
    });

    test('rejects overlap from a different source even when bytes agree', () => {
        const meta = structuredClone(fixture.a.sources[restoreSource]);
        const hash = meta.skillEntries[0].hash?.files.find(file => file.path === 'helper.txt');
        if (!hash) {
            throw new Error('Expected a skill helper.');
        }
        meta.skillEntries = [{ ...meta.skillEntries[0], name: 'Beta', sourcePath: '.agents/skills/beta', sharedFiles: [restoreHelper] }];
        meta.subagentEntries = [];
        meta.pluginEntries = [];
        meta.sharedEntries = [{ sourcePath: restoreHelper, targetPath: restoreHelper, owners: ['skill:Beta'], hash: { sha256: hash.sha256, executable: false } }];
        fixture.a.sources['other/source'] = meta;
        expect(() => InstallationInventory.fromLock(fixture.workspace, fixture.a)).toThrow(
            `Managed destination collision at "${restoreHelper}": "${restoreSource}" (${restoreHelper}) and "other/source" (${restoreHelper}).`,
        );
    });

    test('still validates the source tree when SKILL.md is also shared', async () => {
        overlap(fixture.a, restoreSkill);
        overlap(fixture.b, restoreSkill);
        fixture.activate(fixture.a);
        const manager = createManager({ cwd: fixture.workspace });
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'completed' });
        const hash = fixture.b.sources[restoreSource].skillEntries[0].hash;
        if (!hash) {
            throw new Error('Expected a complete skill hash.');
        }
        hash.files = hash.files.filter(file => file.path !== 'helper.txt');
        hash.treeSha256 = Hashing.hashFileEntries(hash.files);
        fixture.activate(fixture.b);
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager.runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], errors: [expect.objectContaining({ code: 'source-error' })] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });
});
