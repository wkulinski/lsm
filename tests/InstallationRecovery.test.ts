import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import SourceResolver from '../src/core/source/SourceResolver';
import InstallationStateStore from '../src/core/sync/InstallationStateStore';
import InstallationInventory from '../src/core/sync/InstallationInventory';
import Hashing from '../src/core/shared/Hashing';
import { createTempDir } from './helpers';
import { createRestoreFixture, putRestoreFile, restorePlugin, restoreShared } from './fixtures/installationRestore';

describe('installation restoration process interruption', () => {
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
    const interrupt = (phase: string, candidate = false): void => {
        const child = spawnSync(process.execPath, ['--no-warnings', '--loader', './tests/fixtures/typescript-loader.mjs', './tests/fixtures/installationRecovery.mjs', fixture.workspace, fixture.source, phase, candidate ? 'candidate' : 'none'], { cwd: process.cwd(), encoding: 'utf8', timeout: 15000 });
        expect({ signal: child.signal, stderr: child.stderr, stdout: child.stdout }).toMatchObject({ signal: 'SIGKILL', stderr: '', stdout: '' });
    };

    test.each(['mixed', 'before', 'after'])('resumes safely after a hard interruption at %s', async (phase) => {
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
        const old = fs.readFileSync(store().filePath);
        fixture.activate(fixture.b);
        const inputs = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)));
        interrupt(phase);
        const pending = store().readPending();
        expect(pending).not.toBeNull();
        if (phase === 'after') {
            expect(store().read()?.operationId).toBe(pending?.operationId);
            expect(store().read()?.inventory.files).toEqual(InstallationInventory.fromLock(fixture.workspace, fixture.b).files);
        }
        else {
            expect(fs.readFileSync(store().filePath)).toEqual(old);
        }
        if (phase === 'mixed') {
            const b = InstallationInventory.fromLock(fixture.workspace, fixture.b);
            const matches = b.files.map(file => Hashing.sha256File(path.join(fixture.workspace, file.path)) === file.sha256);
            expect(matches).toContain(true);
            expect(matches).toContain(false);
        }
        const committed = phase === 'after' ? fs.readFileSync(store().filePath) : null;
        if (phase === 'after') {
            // Committed recovery retries cleanup only, even when original source bytes are gone.
            fs.rmSync(fixture.source, { recursive: true });
        }
        expect(await manager().runCheckInstallation()).toMatchObject({ status: phase === 'mixed' ? 'repairable' : 'compliant', recoveryPending: true });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
        expect(store().readPending()).toBe(null);
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant', recoveryPending: false });
        if (committed) {
            expect(fs.readFileSync(store().filePath)).toEqual(committed);
        }
        expect(['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)))).toEqual(inputs);
        expect(fs.readdirSync(store().directory)).toEqual([path.basename(store().filePath)]);
    }, 30000);

    test.each(['mixed', 'before', 'after'])('protects edits made before restart at %s', async (phase) => {
        await manager().runRestoreInstallation();
        fixture.activate(fixture.b);
        interrupt(phase);
        putRestoreFile(fixture.workspace, restorePlugin, 'new edit after crash');
        const old = fs.readFileSync(store().filePath);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [], recoveryPending: true });
        expect(fs.readFileSync(path.join(fixture.workspace, restorePlugin), 'utf8')).toBe('new edit after crash');
        expect(fs.readFileSync(store().filePath)).toEqual(old);
    }, 30000);

    test('resumes an interrupted previous-lock migration using durable intent without resupplying the candidate', async () => {
        fixture.activate(fixture.b);
        fs.writeFileSync(path.join(fixture.workspace, 'candidate.json'), JSON.stringify(fixture.a));
        interrupt('mixed', true);
        expect(store().read()).toBe(null);
        expect(store().readPending()?.baselineLock).toEqual(fixture.a);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', baselineOrigin: 'previous-lock', recoveryPending: false });
        expect(fs.readFileSync(path.join(fixture.workspace, restoreShared), 'utf8')).toBe('B shared\n');
    }, 30000);

    test('retains the only migration evidence when a recovery attempt cannot fetch sources', async () => {
        fixture.activate(fixture.b);
        fs.writeFileSync(path.join(fixture.workspace, 'candidate.json'), JSON.stringify(fixture.a));
        interrupt('mixed', true);
        const pending = fs.readFileSync(store().pendingPath);
        vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(() => {
            throw new Error('source temporarily unavailable');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', baselineWritten: false, recoveryPending: true, errors: [{ code: 'source-error' }] });
        expect(fs.readFileSync(store().pendingPath)).toEqual(pending);
        expect(store().read()).toBe(null);
        vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(fixture.resolved);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
    }, 30000);

    test('rejects configuration drift while retaining pending recovery evidence', async () => {
        await manager().runRestoreInstallation();
        fixture.activate(fixture.b);
        interrupt('mixed');
        const pending = fs.readFileSync(store().pendingPath);
        fs.appendFileSync(path.join(fixture.workspace, 'skills.lock.json'), '\n');
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], recoveryPending: true, errors: [{ code: 'recovery-required' }] });
        expect(fs.readFileSync(store().pendingPath)).toEqual(pending);
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
    }, 30000);

    test('rejects a committed operation identity attached to different stored content', async () => {
        await manager().runRestoreInstallation();
        const old = store().read();
        fixture.activate(fixture.b);
        interrupt('after');
        const record = JSON.parse(fs.readFileSync(store().filePath, 'utf8')) as { lock: unknown; files: unknown };
        record.lock = fixture.a;
        record.files = old?.inventory.files;
        fs.writeFileSync(store().filePath, JSON.stringify(record));
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], recoveryPending: true, errors: [{ code: 'invalid-installation-state' }] });
    }, 30000);
});
