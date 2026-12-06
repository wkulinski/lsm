import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import SourceResolver from '../src/core/source/SourceResolver';
import GitRunner from '../src/core/git/GitRunner';
import Hashing from '../src/core/shared/Hashing';
import InstallationStateStore from '../src/core/sync/InstallationStateStore';
import InstallationInventory from '../src/core/sync/InstallationInventory';
import ManagedFileTransaction from '../src/core/sync/ManagedFileTransaction';
import { createTempDir } from './helpers';
import { createRestoreFixture, putRestoreFile, restoreSnapshot, restoreHelper, restoreObsolete, restoreShared, restoreAgent, restorePlugin, restoreSource, restoreSkill } from './fixtures/installationRestore';

describe('public guarded installation restoration', () => {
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
    const baseline = async (): Promise<Buffer> => {
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', baselineWritten: true, recoveryPending: false });
        return fs.readFileSync(store().filePath);
    };

    test('bootstraps a matching installation without source access or configuration changes', async () => {
        const git = vi.spyOn(GitRunner.prototype, 'run').mockImplementation(() => {
            throw new Error('No source access');
        });
        const inputs = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)));
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', changes: [], baselineOrigin: 'none', baselineWritten: true, recoveryPending: false });
        expect(git).not.toHaveBeenCalled();
        expect(['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)))).toEqual(inputs);
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant', baselineOrigin: 'stored', recoveryPending: false });
    });

    test('moves proven A to B across kinds and agents, preserving extras and configuration bytes', async () => {
        await baseline();
        fixture.activate(fixture.b);
        putRestoreFile(fixture.workspace, '.agents/skills/alpha/local.txt', 'extra');
        putRestoreFile(fixture.workspace, '.opencode/plugins/local.js', 'extra plugin');
        const inputs = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)));
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'repairable', baselineOrigin: 'stored' });
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'completed', baselineWritten: true, recoveryPending: false, baselineOrigin: 'stored' });
        expect(result.changes).toContainEqual({ path: restoreObsolete, action: 'remove' });
        InstallationInventory.fromLock(fixture.workspace, fixture.b).files.forEach((file) => {
            const absolute = path.join(fixture.workspace, file.path);
            expect(Hashing.sha256File(absolute)).toBe(file.sha256);
            if (file.executable !== null) {
                expect((fs.statSync(absolute).mode & 0o111) !== 0).toBe(file.executable);
            }
        });
        expect(fs.readFileSync(path.join(fixture.workspace, '.agents/skills/alpha/local.txt'), 'utf8')).toBe('extra');
        expect(fs.existsSync(path.join(fixture.workspace, restoreObsolete))).toBe(false);
        expect(['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)))).toEqual(inputs);
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant' });
    });

    test('restores from stored evidence after relocating a project with an outdated installation', async () => {
        const committed = await baseline();
        const filename = path.basename(store().filePath);
        fixture.activate(fixture.b);
        const moved = path.join(root, 'relocated');
        fs.renameSync(fixture.workspace, moved);
        const relocated = createManager({ cwd: moved });
        const movedStore = new InstallationStateStore({ root: moved, manifestPath: 'skills.json', lockPath: 'skills.lock.json' });
        expect(path.basename(movedStore.filePath)).toBe(filename);
        expect(fs.readFileSync(movedStore.filePath)).toEqual(committed);
        expect(await relocated.runCheckInstallation()).toMatchObject({ status: 'repairable', baselineOrigin: 'stored' });
        expect(await relocated.runRestoreInstallation()).toMatchObject({ status: 'completed', baselineOrigin: 'stored', recoveryPending: false });
        expect(await relocated.runCheckInstallation()).toMatchObject({ status: 'compliant', baselineOrigin: 'stored' });
    });

    test.each([restoreHelper, '.claude/skills/alpha/helper.txt', restoreShared, restoreAgent, restorePlugin, restoreObsolete])('blocks every write when missing and locally modified files coexist at %s', async (modified) => {
        await baseline();
        fixture.activate(fixture.b);
        fs.unlinkSync(path.join(fixture.workspace, restoreSkill));
        putRestoreFile(fixture.workspace, modified, 'local edit');
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [], baselineWritten: false });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('repairs a whole missing tree and individual members at the exact old locked commit', async () => {
        await baseline();
        fs.rmSync(path.join(fixture.workspace, '.agents/skills/alpha'), { recursive: true });
        fs.unlinkSync(path.join(fixture.workspace, '.claude/skills/alpha/helper.txt'));
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'completed' });
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('A helper\n');
    });

    test('restores every registered skill destination through the same public operation', async () => {
        fixture = createRestoreFixture(path.join(root, 'agents'), { agents: ['adal', 'amp', 'antigravity', 'augment', 'claude-code', 'cline', 'codebuddy', 'codex', 'command-code', 'continue', 'cortex', 'crush', 'cursor', 'droid', 'gemini-cli', 'github-copilot', 'goose', 'iflow-cli', 'junie', 'kilo', 'kimi-cli', 'kiro-cli', 'kode', 'mcpjam', 'mistral-vibe', 'mux', 'neovate', 'opencode', 'openclaw', 'openhands', 'pi', 'pochi', 'qoder', 'qwen-code', 'replit', 'roo', 'trae', 'trae-cn', 'universal', 'windsurf', 'zencoder'] });
        await baseline();
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant' });
    });

    test.each(['pending-symlink', 'pending-corrupt', 'baseline-corrupt', 'target-symlink'] as const)('rejects %s without managed writes', async (kind) => {
        await baseline();
        fixture.activate(fixture.b);
        if (kind === 'pending-symlink') {
            fs.symlinkSync(path.join(fixture.workspace, 'skills.json'), store().pendingPath);
        }
        else if (kind === 'pending-corrupt') {
            fs.writeFileSync(store().pendingPath, '{}');
        }
        else if (kind === 'baseline-corrupt') {
            fs.writeFileSync(store().filePath, '{}');
        }
        else {
            fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
            fs.symlinkSync(path.join(fixture.workspace, 'skills.json'), path.join(fixture.workspace, restoreHelper));
        }
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('does not let a candidate matching a local edit replace stored history', async () => {
        await baseline();
        fixture.activate(fixture.b);
        putRestoreFile(fixture.workspace, restoreHelper, 'local C');
        const candidate = structuredClone(fixture.a);
        const hash = candidate.sources[restoreSource].skillEntries[0].hash;
        if (!hash) {
            throw new Error('Missing fixture hash');
        }
        const member = hash.files.find(file => file.path === 'helper.txt');
        if (!member) {
            throw new Error('Missing fixture member');
        }
        member.sha256 = Hashing.sha256Buffer(Buffer.from('local C'));
        hash.treeSha256 = Hashing.hashFileEntries(hash.files);
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation({ previousLock: candidate })).toMatchObject({ status: 'error', errors: [{ code: 'previous-lock-with-baseline' }], changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('rejects a candidate alongside stored evidence before any writes', async () => {
        await baseline();
        fixture.activate(fixture.b);
        const before = restoreSnapshot(fixture.workspace);
        for (const method of ['runCheckInstallation', 'runRestoreInstallation'] as const) {
            expect(await manager()[method]({ previousLock: fixture.b })).toMatchObject({ status: 'error', errors: [{ code: 'previous-lock-with-baseline' }] });
        }
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('migrates with previousLock only after checking actual candidate files', async () => {
        fixture.activate(fixture.b);
        expect(await manager().runCheckInstallation({ previousLock: fixture.a })).toMatchObject({ status: 'repairable', baselineOrigin: 'previous-lock' });
        expect(fs.existsSync(store().directory)).toBe(false);
        expect(await manager().runRestoreInstallation({ previousLock: fixture.a })).toMatchObject({ status: 'completed', baselineOrigin: 'previous-lock' });
        expect(store().read()?.inventory.files).toEqual(InstallationInventory.fromLock(fixture.workspace, fixture.b).files);
    });

    test('rejects missing evidence and unsafe candidate-only obsolete paths without writes', async () => {
        fixture.activate(fixture.b);
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [] });
        const candidate = structuredClone(fixture.a);
        candidate.sources[restoreSource].pluginEntries = [{ sourcePath: 'skills.json', targetPath: 'skills.json', hash: { sha256: Hashing.sha256File(path.join(fixture.workspace, 'skills.json')), executable: false } }];
        expect(await manager().runRestoreInstallation({ previousLock: candidate })).toMatchObject({ status: 'error', changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test.each(['file-to-directory', 'directory-to-file'] as const)('performs the guarded %s transition', async (shape) => {
        fixture = createRestoreFixture(path.join(root, 'shape'), { shape });
        await baseline();
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant' });
    });

    test.each(['extra', 'modified', 'symlink'])('blocks directory replacement with an %s descendant before all writes', async (kind) => {
        fixture = createRestoreFixture(path.join(root, 'shape'), { shape: 'directory-to-file' });
        await baseline();
        fixture.activate(fixture.b);
        const relative = kind === 'modified' ? '.agents/skills/alpha/shape/nested/value.txt' : '.agents/skills/alpha/shape/local.txt';
        if (kind === 'symlink') {
            fs.symlinkSync(path.join(fixture.workspace, 'skills.json'), path.join(fixture.workspace, relative));
        }
        else {
            putRestoreFile(fixture.workspace, relative, 'user edit');
        }
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test.each([false, true])('rejects incomplete B before obsolete cleanup (consistent digest: %s)', async (consistent) => {
        await baseline();
        const b = structuredClone(fixture.b);
        const hash = b.sources[restoreSource].skillEntries[0].hash;
        if (!hash) {
            throw new Error('Missing hash');
        }
        hash.files = hash.files.filter(file => file.path !== 'helper.txt');
        if (consistent) {
            hash.treeSha256 = Hashing.hashFileEntries(hash.files);
        }
        fixture.activate(b);
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('migrates executable v5 shared files using content-only evidence', async () => {
        fixture = createRestoreFixture(path.join(root, 'legacy'), { version: 5 });
        fixture.activate(fixture.b);
        expect(await manager().runRestoreInstallation({ previousLock: fixture.a })).toMatchObject({ status: 'completed' });
        expect(fs.statSync(path.join(fixture.workspace, restoreShared)).mode & 0o111).toBe(0o111);
        expect(store().read()?.inventory.files.find(file => file.path === restoreShared)?.executable).toBe(null);
    });

    test.each(['lock', 'manifest'])('blocks promotion when the %s changes during managed writes', async (input) => {
        const old = await baseline();
        fixture.activate(fixture.b);
        const rename = fs.renameSync.bind(fs);
        let changed = false;
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (!changed && String(from).endsWith('.stage')) {
                changed = true;
                fs.appendFileSync(path.join(fixture.workspace, input === 'lock' ? 'skills.lock.json' : 'skills.json'), '\n');
            }
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', baselineWritten: false });
        expect(fs.readFileSync(store().filePath)).toEqual(old);
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('A helper\n');
    });

    test('reports source errors without changing managed files, baseline or configuration', async () => {
        await baseline();
        fixture.activate(fixture.b);
        fs.rmSync(fixture.source, { recursive: true });
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], errors: [{ code: 'source-error' }] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('preserves new edits during incomplete rollback, keeps intent and safely resumes mixed A/B', async () => {
        const old = await baseline();
        fixture.activate(fixture.b);
        const rename = fs.renameSync.bind(fs);
        let writes = 0;
        let first = '';
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(from).endsWith('.stage') && ++writes === 2) {
                fs.writeFileSync(first, 'concurrent edit');
                throw new Error('second write failed');
            }
            rename(from, to);
            if (String(from).endsWith('.stage') && !first) {
                first = String(to);
            }
        });
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'partial', baselineWritten: false, recoveryPending: true });
        expect(fs.readFileSync(store().filePath)).toEqual(old);
        expect(fs.readFileSync(first, 'utf8')).toBe('concurrent edit');
        vi.restoreAllMocks();
        vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(fixture.resolved);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [], recoveryPending: true });
        putRestoreFile(fixture.workspace, path.relative(fixture.workspace, first), 'A shared\n', 0o755);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
    });

    test('retains the old baseline and rolls back if promotion fails', async () => {
        const old = await baseline();
        fixture.activate(fixture.b);
        const promote = vi.spyOn(InstallationStateStore.prototype, 'promote').mockImplementation(() => {
            throw new Error('promotion failed');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', baselineWritten: false, changes: [], recoveryPending: false });
        expect(fs.readFileSync(store().filePath)).toEqual(old);
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('A helper\n');
        promote.mockRestore();
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed' });
    });

    test.each(['write', 'mode', 'rename', 'unlink'] as const)('rolls back a managed %s failure and finishes safely on retry', async (failure) => {
        const old = await baseline();
        fixture.activate(fixture.b);
        const before = InstallationInventory.fromLock(fixture.workspace, fixture.a).files.map(file => ({ path: file.path, content: fs.readFileSync(path.join(fixture.workspace, file.path)) }));
        let injected = false;
        const write = fs.writeFileSync.bind(fs);
        const chmod = fs.fchmodSync.bind(fs);
        const rename = fs.renameSync.bind(fs);
        const unlink = fs.unlinkSync.bind(fs);
        const fail = (): never => {
            injected = true;
            throw new Error('injected managed failure');
        };
        vi.spyOn(fs, 'writeFileSync').mockImplementation((target, content, options) => {
            const text = Buffer.isBuffer(content) ? content.toString('utf8') : '';
            if (failure === 'write' && !injected && typeof target === 'number' && text.startsWith('B')) {
                fail();
            }
            write(target, content, options);
        });
        vi.spyOn(fs, 'fchmodSync').mockImplementation((target, mode) => {
            if (failure === 'mode' && !injected) {
                fail();
            }
            chmod(target, mode);
        });
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (failure === 'rename' && !injected && String(from).endsWith('.stage')) {
                fail();
            }
            rename(from, to);
        });
        vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
            if (failure === 'unlink' && !injected && String(target).endsWith('/obsolete.txt')) {
                fail();
            }
            unlink(target);
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', baselineWritten: false, changes: [], recoveryPending: false });
        expect(injected).toBe(true);
        expect(fs.readFileSync(store().filePath)).toEqual(old);
        before.forEach((file) => {
            expect(fs.readFileSync(path.join(fixture.workspace, file.path))).toEqual(file.content);
        });
        vi.restoreAllMocks();
        vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(fixture.resolved);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
    });

    test('recognizes a promotion that succeeded before its wrapper threw and never rolls it back', async () => {
        await baseline();
        fixture.activate(fixture.b);
        const rename = fs.renameSync.bind(fs);
        vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (String(to) === store().filePath) {
                throw new Error('after atomic promotion');
            }
        });
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'completed', baselineWritten: true, recoveryPending: true });
        expect(result.paths.every(file => file.state === 'current')).toBe(true);
        expect(store().read()?.inventory.files).toEqual(InstallationInventory.fromLock(fixture.workspace, fixture.b).files);
    });

    test('rechecks post-write content and preserves a concurrent edit on verification failure', async () => {
        const old = await baseline();
        fixture.activate(fixture.b);
        const descriptor = Object.getOwnPropertyDescriptor(ManagedFileTransaction.prototype, 'apply');
        const apply = descriptor?.value as ManagedFileTransaction['apply'];
        vi.spyOn(ManagedFileTransaction.prototype, 'apply').mockImplementation(function (this: ManagedFileTransaction, ...args) {
            apply.apply(this, args);
            putRestoreFile(fixture.workspace, restorePlugin, 'new user edit');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'partial', baselineWritten: false, recoveryPending: true, errors: [{ code: 'installation-not-verified' }] });
        expect(fs.readFileSync(store().filePath)).toEqual(old);
        expect(fs.readFileSync(path.join(fixture.workspace, restorePlugin), 'utf8')).toBe('new user edit');
    });

    test('reclassifies a formerly missing target that appears after planning and performs zero managed writes', async () => {
        const old = await baseline();
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        const descriptor = Object.getOwnPropertyDescriptor(ManagedFileTransaction.prototype, 'apply');
        const apply = descriptor?.value as ManagedFileTransaction['apply'];
        vi.spyOn(ManagedFileTransaction.prototype, 'apply').mockImplementation(function (this: ManagedFileTransaction, ...args) {
            putRestoreFile(fixture.workspace, restoreHelper, 'concurrent new file');
            apply.apply(this, args);
        });
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'error', baselineWritten: false, changes: [], errors: [{ code: 'concurrent-change' }] });
        expect(result.paths).toContainEqual(expect.objectContaining({ path: restoreHelper, state: 'modified' }));
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('concurrent new file');
        expect(fs.readFileSync(store().filePath)).toEqual(old);
    });

    test('returns committed success on cleanup failure and later cleans only after disk recheck', async () => {
        await baseline();
        fixture.activate(fixture.b);
        const clear = vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('cleanup failed');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', baselineWritten: true, recoveryPending: true, errors: [{ code: 'cleanup-failed' }] });
        const committed = fs.readFileSync(store().filePath);
        clear.mockRestore();
        putRestoreFile(fixture.workspace, restorePlugin, 'user edit after commit');
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [], baselineWritten: true, recoveryPending: true });
        expect(fs.readFileSync(store().filePath)).toEqual(committed);
        putRestoreFile(fixture.workspace, restorePlugin, 'B plugin\n');
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', changes: [], recoveryPending: false });
        expect(fs.readFileSync(store().filePath)).toEqual(committed);
    });

    test.each([restoreHelper, '.agents/skills/alpha', restoreShared, restoreAgent, restorePlugin])('repairs missing %s after matching committed cleanup', async (missing) => {
        await baseline();
        fixture.activate(fixture.b);
        const clear = vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('cleanup failed');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', baselineWritten: true, recoveryPending: true });
        clear.mockRestore();
        const committedOperation = store().read()?.operationId;
        const inputs = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)));
        fs.rmSync(path.join(fixture.workspace, missing), { recursive: true });
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'repairable', recoveryPending: true });
        const result = await manager().runRestoreInstallation();
        expect(result).toMatchObject({ status: 'completed', baselineWritten: true, recoveryPending: false, baselineOrigin: 'stored' });
        expect(result.changes).toContainEqual({ path: missing === '.agents/skills/alpha' ? restoreHelper : missing, action: 'write' });
        expect(store().read()?.operationId).not.toBe(committedOperation);
        expect(store().readPending()).toBeNull();
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant', recoveryPending: false });
        expect(['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(fixture.workspace, file)))).toEqual(inputs);
    });

    test('preserves pending and missing files when committed recovery material was edited', async () => {
        await baseline();
        fixture.activate(fixture.b);
        const clear = vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('cleanup failed');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: true });
        clear.mockRestore();
        const pending = store().readPending();
        if (!pending) {
            throw new Error('Expected committed recovery intent.');
        }
        const stage = ManagedFileTransaction.stagePath(store().directory, pending.operationId, restoreHelper);
        fs.writeFileSync(stage, 'user edit to recovery material');
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', changes: [], baselineWritten: true, recoveryPending: true, errors: [{ code: 'recovery-required' }] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });

    test('reports failed committed cleanup without claiming missing files were repaired', async () => {
        await baseline();
        fixture.activate(fixture.b);
        const clear = vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('cleanup unavailable');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: true });
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'error', exitCode: 1, changes: [], baselineWritten: true, recoveryPending: true, errors: [{ code: 'restore-failed', message: 'cleanup unavailable' }] });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
        clear.mockRestore();
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: false });
        expect(await manager().runCheckInstallation()).toMatchObject({ status: 'compliant' });
    });

    test('does not clean committed pending or repair missing files when local edits coexist', async () => {
        await baseline();
        fixture.activate(fixture.b);
        const clear = vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('cleanup failed');
        });
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'completed', recoveryPending: true });
        clear.mockRestore();
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        putRestoreFile(fixture.workspace, restorePlugin, 'user edit after commit');
        const before = restoreSnapshot(fixture.workspace);
        expect(await manager().runRestoreInstallation()).toMatchObject({ status: 'conflict', changes: [], baselineWritten: true, recoveryPending: true });
        expect(restoreSnapshot(fixture.workspace)).toEqual(before);
    });
});
