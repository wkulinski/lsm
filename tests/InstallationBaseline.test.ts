import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import Hashing from '../src/core/shared/Hashing';
import { resolveLockPath, resolveManifestPath } from '../src/core/manager/configPaths';
import InstallationInventory from '../src/core/sync/InstallationInventory';
import InstallationInspector from '../src/core/sync/InstallationInspector';
import InstallationError from '../src/core/sync/InstallationError';
import InstallationStateStore from '../src/core/sync/InstallationStateStore';
import InstallationBaselineValidator from '../src/core/sync/InstallationBaselineValidator';
import type { InstallationCheckResult, InstallationDiagnostic } from '../src/core/types/installation';
import type { LockData } from '../src/core/types';
import { createTempDir, writeJson } from './helpers';

const source = 'local/locked';
const skillPath = '.agents/skills/alpha/SKILL.md';
const helperPath = '.agents/skills/alpha/helper.txt';
const sharedPath = '.agents/skills/_shared/common.txt';
const pluginPath = '.opencode/plugins/helper.ts';
const digest = (content: string): string => Hashing.sha256Buffer(Buffer.from(content));

function expectDiagnostic(action: () => unknown, code: InstallationDiagnostic['code']): void {
    try {
        action();
    }
    catch (error) {
        expect(error).toBeInstanceOf(InstallationError);
        expect((error as InstallationError).diagnostic.code).toBe(code);
        return;
    }
    throw new Error(`Expected installation diagnostic: ${code}`);
}

interface StoredFixture {
    files: { path: string; executable?: boolean | null }[];
    lock: { sources: { [key: string]: { pluginEntries: { targetPath: string }[] } } };
    trusted?: boolean;
}

function storeFor(root: string, options: { manifestPath?: string; lockPath?: string } = {}): InstallationStateStore {
    return new InstallationStateStore({
        root,
        manifestPath: resolveManifestPath(root, options.manifestPath),
        lockPath: resolveLockPath(root, options.lockPath),
    });
}

function fixture(content = 'A', version = 6): LockData {
    const files = ['SKILL.md', 'helper.txt'].map(file => ({ path: file, sha256: digest(content) }));
    return {
        schemaVersion: version,
        agents: ['codex'],
        subagents: version === 6
            ? ['opencode']
            : [],
        sources: {
            [source]: {
                mode: 'explicit', listedAt: null,
                skillEntries: [{ name: 'Alpha', sourcePath: '.agents/skills/alpha', sharedFiles: [sharedPath], hash: { files, treeSha256: Hashing.hashFileEntries(files) } }],
                ...(version === 6
                    ? {
                        subagentMode: 'explicit' as const,
                        subagentEntries: [{ name: 'Advisor', sourcePath: '.opencode/agent/advisor.md', targetPath: '.opencode/agents/advisor.md', sharedFiles: [], hash: { sha256: digest(content), executable: false } }],
                        pluginEntries: [{ sourcePath: pluginPath, targetPath: pluginPath, hash: { sha256: digest(content), executable: false } }],
                        sharedEntries: [{ sourcePath: sharedPath, targetPath: sharedPath, hash: { sha256: digest(content), executable: true }, owners: ['skill:Alpha'] }],
                    }
                    : {
                        sharedFileHashes: [{ path: sharedPath, sha256: digest(content) }],
                    }),
                resolved: { requestedRef: null, defaultBranch: 'main', resolvedRef: 'main', resolvedCommit: digest(content).slice(0, 40), subpath: null, resolvedAt: null },
            },
        },
    };
}

function put(root: string, file: string, content: string, mode = 0o644): void {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    fs.chmodSync(absolute, mode);
}

function install(root: string, lock: LockData, content: string): void {
    InstallationInventory.fromLock(root, lock).files.forEach((file) => {
        put(root, file.path, content, file.executable ? 0o755 : 0o644);
    });
}

function snapshot(root: string): unknown[] {
    const visit = (relative: string): unknown[] => {
        const absolute = path.join(root, relative);
        const stat = fs.lstatSync(absolute);
        const entry = { path: relative, mode: stat.mode, content: stat.isFile() ? fs.readFileSync(absolute).toString('hex') : stat.isSymbolicLink() ? fs.readlinkSync(absolute) : null };
        return [entry, ...(stat.isDirectory() ? fs.readdirSync(absolute).sort().flatMap(name => visit(relative ? `${relative}/${name}` : name)) : [])];
    };
    return visit('');
}

describe('installation baseline evidence', () => {
    let root: string;
    let store: InstallationStateStore;
    let validator: InstallationBaselineValidator;
    beforeEach(() => {
        root = createTempDir();
        store = storeFor(root);
        validator = new InstallationBaselineValidator(store);
        writeJson(path.join(root, 'skills.json'), { schemaVersion: 2, agents: ['codex'], sources: [] });
        writeJson(path.join(root, 'skills.lock.json'), fixture());
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });

    function check(lock: LockData): InstallationCheckResult {
        return new InstallationInspector().inspect({ root, target: store.validateLock(lock) });
    }

    function promote(lock = fixture(), operationId: string = randomUUID()): void {
        store.promote({ lock, operationId, verification: check(lock) });
    }

    function writeState(value: unknown): void {
        fs.mkdirSync(store.directory, { recursive: true });
        writeJson(store.filePath, value);
    }

    function readState(): StoredFixture {
        return JSON.parse(fs.readFileSync(store.filePath, 'utf8')) as StoredFixture;
    }

    test('absent state and target-only inspection do not create metadata or change inputs', () => {
        install(root, fixture(), 'A');
        put(root, '.agents/skills/unmanaged/local.txt', 'local');
        const before = snapshot(root);
        expect(store.read()).toBeNull();
        expect(validator.resolve({ targetLock: fixture() })).toMatchObject({ origin: 'none', inspection: { status: 'compliant' } });
        expect(snapshot(root)).toEqual(before);
        expect(fs.existsSync(store.directory)).toBe(false);
    });

    test('round-trips an independent baseline, provenance, explicit modes and operation identity', () => {
        const lock = fixture();
        install(root, lock, 'A');
        put(root, '.agents/skills/alpha/local.txt', 'unmanaged');
        const configBefore = ['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(root, file)));
        const operationId = randomUUID();
        promote(lock, operationId);
        expect(['skills.json', 'skills.lock.json'].map(file => fs.readFileSync(path.join(root, file)))).toEqual(configBefore);
        writeJson(path.join(root, 'skills.lock.json'), fixture('B'));
        expect(store.read()).toMatchObject({ operationId, inventory: { files: store.validateLock(lock).files } });
        const record = readState();
        expect(record.lock).toEqual(lock);
        expect(record.files.find(file => file.path === skillPath)?.executable).toBeNull();
        expect(record.files.find(file => file.path === sharedPath)?.executable).toBe(true);
        expect(fs.readFileSync(path.join(root, '.agents/skills/alpha/local.txt'), 'utf8')).toBe('unmanaged');
        expect(fs.readdirSync(store.directory)).toEqual([path.basename(store.filePath)]);
    });

    test('scopes state to both active configuration paths and rejects a copied foreign record', () => {
        install(root, fixture(), 'A');
        promote();
        const otherManifest = storeFor(root, { manifestPath: 'other.json' });
        const otherLock = storeFor(root, { lockPath: 'other.lock.json' });
        expect(otherManifest.filePath).not.toBe(store.filePath);
        expect(otherLock.filePath).not.toBe(store.filePath);
        expect(otherManifest.read()).toBeNull();
        expect(otherLock.read()).toBeNull();
        expect(storeFor(root, { manifestPath: path.join(root, 'skills.json'), lockPath: './skills.lock.json' }).filePath).toBe(store.filePath);
        fs.copyFileSync(store.filePath, otherManifest.filePath);
        expectDiagnostic(() => otherManifest.read(), 'invalid-installation-state');
    });

    test('retains the baseline and pending identity after relocating the project', () => {
        install(root, fixture(), 'A');
        const operationId = randomUUID();
        promote(fixture(), operationId);
        const pending = { schemaVersion: 1 as const, operationId, configurationHashes: store.configurationHashes(), targetLock: fixture(), baselineLock: null };
        store.prepare(pending);
        const baselineBytes = fs.readFileSync(store.filePath);
        const pendingBytes = fs.readFileSync(store.pendingPath);
        expect(JSON.parse(baselineBytes.toString('utf8'))).toMatchObject({ identity: { manifestPath: 'skills.json', lockPath: 'skills.lock.json' } });
        const filename = path.basename(store.filePath);
        const moved = `${root}-moved`;
        fs.renameSync(root, moved);
        root = moved;
        store = storeFor(root);
        expect(path.basename(store.filePath)).toBe(filename);
        expect(store.read()?.operationId).toBe(operationId);
        expect(store.readPending()).toEqual(pending);
        expect(store.configurationHashes()).toEqual(pending.configurationHashes);
        expect(fs.readFileSync(store.filePath)).toEqual(baselineBytes);
        expect(fs.readFileSync(store.pendingPath)).toEqual(pendingBytes);
    });

    test('retains the old baseline and removes the temporary file when atomic replacement fails', () => {
        install(root, fixture(), 'A');
        promote();
        const before = fs.readFileSync(store.filePath);
        install(root, fixture('B'), 'B');
        vi.spyOn(fs, 'renameSync').mockImplementation(() => {
            throw new Error('injected rename failure');
        });
        expect(() => {
            promote(fixture('B'));
        }).toThrow('injected rename failure');
        expect(fs.readFileSync(store.filePath)).toEqual(before);
        expect(fs.readdirSync(store.directory)).toEqual([path.basename(store.filePath)]);
    });

    test('retains old baseline when final verification changes after temporary-file creation', () => {
        install(root, fixture(), 'A');
        promote();
        const before = fs.readFileSync(store.filePath);
        install(root, fixture('B'), 'B');
        vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
            put(root, skillPath, 'local edit');
        });
        expectDiagnostic(() => {
            promote(fixture('B'));
        }, 'installation-not-verified');
        expect(fs.readFileSync(store.filePath)).toEqual(before);
        expect(fs.readdirSync(store.directory)).toEqual([path.basename(store.filePath)]);
    });

    test('retains old baseline when flushing the pending state fails', () => {
        install(root, fixture(), 'A');
        promote();
        const before = fs.readFileSync(store.filePath);
        vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
            throw new Error('injected flush failure');
        });
        expect(() => {
            promote();
        }).toThrow('injected flush failure');
        expect(fs.readFileSync(store.filePath)).toEqual(before);
        expect(fs.readdirSync(store.directory)).toEqual([path.basename(store.filePath)]);
    });

    test.each(['symlink', 'modified'] as const)('rejects %s pending state before atomic replacement', (kind) => {
        install(root, fixture(), 'A');
        promote();
        const before = fs.readFileSync(store.filePath);
        const configBefore = fs.readFileSync(path.join(root, 'skills.json'));
        vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
            const name = fs.readdirSync(store.directory).find(file => file.endsWith('.tmp'));
            if (!name) {
                throw new Error('Expected pending state during promotion.');
            }
            const pending = path.join(store.directory, name);
            if (kind === 'symlink') {
                fs.unlinkSync(pending);
                fs.symlinkSync(path.join(root, 'skills.json'), pending);
            }
            else {
                fs.writeFileSync(pending, '{}');
            }
        });
        expectDiagnostic(() => {
            promote();
        }, kind === 'symlink' ? 'unsafe-path' : 'invalid-installation-state');
        expect(fs.readFileSync(store.filePath)).toEqual(before);
        expect(fs.readFileSync(path.join(root, 'skills.json'))).toEqual(configBefore);
        if (kind === 'symlink') {
            const pending = fs.readdirSync(store.directory).find(file => file.endsWith('.tmp'));
            expect(pending && fs.lstatSync(path.join(store.directory, pending)).isSymbolicLink()).toBe(true);
        }
        else {
            expect(fs.readdirSync(store.directory)).toEqual([path.basename(store.filePath)]);
        }
    });

    test.each(['missing', 'duplicate', 'extra', 'partial', 'error'] as const)('rejects %s final-verification reports before writes', (kind) => {
        install(root, fixture(), 'A');
        const verification = check(fixture());
        if (kind === 'missing') {
            verification.paths.pop();
        }
        if (kind === 'duplicate') {
            verification.paths[1] = verification.paths[0];
        }
        if (kind === 'extra') {
            verification.paths.push({ path: 'unmanaged', state: 'current', owners: [], reason: 'test' });
        }
        if (kind === 'partial') {
            verification.paths[0].state = 'missing';
        }
        if (kind === 'error') {
            verification.errors.push({ code: 'filesystem-error', message: 'test' });
        }
        const before = snapshot(root);
        expectDiagnostic(() => {
            store.promote({ lock: fixture(), operationId: randomUUID(), verification });
        }, 'installation-not-verified');
        expect(snapshot(root)).toEqual(before);
    });

    test('rejects a stale successful report and does not establish a partial baseline', () => {
        install(root, fixture(), 'A');
        const verification = check(fixture());
        fs.unlinkSync(path.join(root, helperPath));
        const before = snapshot(root);
        expectDiagnostic(() => {
            store.promote({ lock: fixture(), operationId: randomUUID(), verification });
        }, 'installation-not-verified');
        expect(snapshot(root)).toEqual(before);
    });

    test.each([false, true])('cannot promote while obsolete files remain (stored baseline: %s)', (stored) => {
        const oldLock = fixture();
        install(root, oldLock, 'A');
        if (stored) {
            promote(oldLock);
        }
        const baseline = store.validateLock(oldLock);
        const targetLock = fixture('B');
        targetLock.sources[source].pluginEntries = [];
        install(root, targetLock, 'B');
        const before = snapshot(root);
        const verification = check(targetLock);
        expect(verification.status).toBe('compliant');
        expectDiagnostic(() => {
            store.promote({ lock: targetLock, operationId: randomUUID(), verification, baseline });
        }, 'installation-not-verified');
        expect(snapshot(root)).toEqual(before);
        fs.unlinkSync(path.join(root, pluginPath));
        store.promote({ lock: targetLock, operationId: randomUUID(), verification: check(targetLock), baseline });
        expect(store.read()?.inventory.files.some(file => file.path === pluginPath)).toBe(false);
    });

    test.each([false, true])('promotes only after a fully verified file/directory transition (directory to file: %s)', (directoryToFile) => {
        const pluginLock = (file: string, content: string): LockData => {
            const lock = fixture(content);
            lock.agents = [];
            lock.sources[source].skillEntries = [];
            lock.sources[source].sharedEntries = [];
            lock.sources[source].subagentEntries = [];
            const filePath = `.opencode/plugins/${file}`;
            lock.sources[source].pluginEntries = [{ sourcePath: filePath, targetPath: filePath, hash: { sha256: digest(content), executable: false } }];
            return lock;
        };
        const parent = '.opencode/plugins/shape.ts';
        const oldLock = pluginLock(directoryToFile ? 'shape.ts/child.ts' : 'shape.ts', 'A');
        const targetLock = pluginLock(directoryToFile ? 'shape.ts' : 'shape.ts/child.ts', 'B');
        install(root, oldLock, 'A');
        promote(oldLock);
        if (directoryToFile) {
            fs.unlinkSync(path.join(root, parent, 'child.ts'));
            fs.rmdirSync(path.join(root, parent));
        }
        else {
            fs.unlinkSync(path.join(root, parent));
        }
        install(root, targetLock, 'B');
        promote(targetLock);
        expect(store.read()?.inventory.files).toEqual(store.validateLock(targetLock).files);
    });

    test('rejects a non-operation identity before writes', () => {
        install(root, fixture(), 'A');
        const before = snapshot(root);
        expectDiagnostic(() => {
            promote(fixture(), 'true');
        }, 'invalid-installation-state');
        expect(snapshot(root)).toEqual(before);
    });

    test.each<{ value: unknown; code: InstallationDiagnostic['code'] }>([
        { value: null, code: 'invalid-installation-state' },
        { value: [], code: 'invalid-installation-state' },
        { value: {}, code: 'unsupported-installation-state' },
        { value: { schemaVersion: 9 }, code: 'unsupported-installation-state' },
        { value: { schemaVersion: 1 }, code: 'invalid-installation-state' },
    ])('rejects unknown or malformed stored state ($value)', ({ value, code }) => {
        writeState(value);
        const before = snapshot(root);
        expectDiagnostic(() => store.read(), code);
        expect(snapshot(root)).toEqual(before);
    });

    test('rejects invalid JSON without trying candidate fallback', () => {
        put(root, path.relative(root, store.filePath), '{');
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture('B'), previousLock: fixture() }), 'invalid-installation-state');
        expect(snapshot(root)).toEqual(before);
    });

    test.each(['files', 'lock', 'mode', 'unknown-field'] as const)('revalidates stored %s before it can authorize writes', (kind) => {
        install(root, fixture(), 'A');
        promote();
        const record = readState();
        if (kind === 'files') {
            delete record.files[0].executable;
        }
        if (kind === 'lock') {
            record.lock.sources[source].pluginEntries[0].targetPath = 'outside.ts';
        }
        if (kind === 'mode') {
            record.files[0].executable = record.files[0].executable === null ? true : null;
        }
        if (kind === 'unknown-field') {
            record.trusted = true;
        }
        writeState(record);
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture(), previousLock: fixture() }), kind === 'lock' ? 'unsafe-path' : 'invalid-installation-state');
        expect(snapshot(root)).toEqual(before);
    });

    test.each(['file', 'directory', 'parent'] as const)('rejects a symlinked state %s', (kind) => {
        install(root, fixture(), 'A');
        const destination = path.join(root, 'elsewhere');
        fs.mkdirSync(destination);
        if (kind === 'file') {
            fs.mkdirSync(store.directory, { recursive: true });
            put(root, 'elsewhere/state.json', '{}');
            fs.symlinkSync(path.join(destination, 'state.json'), store.filePath);
        }
        else if (kind === 'directory') {
            fs.mkdirSync(path.dirname(store.directory), { recursive: true });
            fs.symlinkSync(destination, store.directory);
        }
        else {
            fs.symlinkSync(destination, path.join(root, 'var'));
        }
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture(), previousLock: fixture() }), 'unsafe-path');
        expectDiagnostic(() => {
            promote();
        }, 'unsafe-path');
        expect(snapshot(root)).toEqual(before);
    });

    test('rejects a non-file state object', () => {
        fs.mkdirSync(store.filePath, { recursive: true });
        expectDiagnostic(() => store.read(), 'unsafe-path');
    });

    test.each(['var/lsm/installation-state/config.json', 'var/lsm', 'var'])('rejects configuration overlapping state at %s', (manifestPath) => {
        expectDiagnostic(() => storeFor(root, { manifestPath }), 'unsafe-path');
    });

    test('rejects managed destinations overlapping either input configuration', () => {
        const lock = fixture();
        for (const options of [{ manifestPath: pluginPath }, { lockPath: '.agents/skills/alpha' }]) {
            const conflicting = storeFor(root, options);
            expectDiagnostic(() => conflicting.validateLock(lock), 'unsafe-path');
        }
    });

    test('rejects configuration aliases through symlinks before they can hide overlap', () => {
        fs.mkdirSync(path.join(root, '.opencode'), { recursive: true });
        fs.symlinkSync(path.join(root, '.opencode'), path.join(root, 'config-link'));
        const before = snapshot(root);
        expectDiagnostic(() => storeFor(root, { lockPath: 'config-link/plugins/helper.ts' }), 'unsafe-path');
        expect(snapshot(root)).toEqual(before);
    });

    test('refuses promotion over corrupt state even with successful verification', () => {
        install(root, fixture(), 'A');
        writeState({ schemaVersion: 1 });
        const before = snapshot(root);
        expectDiagnostic(() => {
            promote();
        }, 'invalid-installation-state');
        expect(snapshot(root)).toEqual(before);
    });

    test('rechecks state parent safety at commit and never cleans through a substituted symlink', () => {
        install(root, fixture(), 'A');
        promote();
        const old = fs.readFileSync(store.filePath);
        const displaced = path.join(root, 'displaced-state');
        const outside = path.join(root, 'outside');
        fs.mkdirSync(outside);
        const rename = fs.renameSync.bind(fs);
        vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
            rename(store.directory, displaced);
            fs.symlinkSync(outside, store.directory);
        });
        expectDiagnostic(() => {
            promote();
        }, 'unsafe-path');
        expect(fs.readFileSync(path.join(displaced, path.basename(store.filePath)))).toEqual(old);
        expect(fs.readdirSync(outside)).toEqual([]);
    });

    test('accepts a complete candidate A and resumed A/B mixture with missing members without writes', () => {
        const previousLock = fixture();
        const targetLock = fixture('B');
        install(root, previousLock, 'A');
        const initial = snapshot(root);
        expect(validator.resolve({ targetLock, previousLock })).toMatchObject({ origin: 'previous-lock', inspection: { status: 'repairable' } });
        expect(snapshot(root)).toEqual(initial);
        put(root, skillPath, 'B');
        fs.unlinkSync(path.join(root, helperPath));
        put(root, '.agents/skills/alpha/local.txt', 'unmanaged');
        const before = snapshot(root);
        const result = validator.resolve({ targetLock, previousLock });
        expect(result.inspection.paths).toEqual(expect.arrayContaining([
            expect.objectContaining({ path: skillPath, state: 'current' }),
            expect.objectContaining({ path: helperPath, state: 'missing' }),
            expect.objectContaining({ path: sharedPath, state: 'outdated' }),
        ]));
        expect(snapshot(root)).toEqual(before);
        expect(fs.existsSync(store.directory)).toBe(false);
    });

    test('accepts absent obsolete members and reports unchanged existing obsolete members', () => {
        const previousLock = fixture();
        const targetLock = fixture('B');
        targetLock.sources[source].pluginEntries = [];
        install(root, previousLock, 'A');
        expect(validator.resolve({ targetLock, previousLock }).inspection.paths).toContainEqual(expect.objectContaining({ path: pluginPath, state: 'obsolete' }));
        fs.unlinkSync(path.join(root, pluginPath));
        expect(validator.resolve({ targetLock, previousLock }).origin).toBe('previous-lock');
    });

    test.each([skillPath, pluginPath, sharedPath])('rejects local changes at candidate-managed %s before any write', (file) => {
        install(root, fixture(), 'A');
        put(root, file, 'local edit');
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture('B'), previousLock: fixture() }), 'invalid-previous-lock');
        expect(snapshot(root)).toEqual(before);
    });

    test('rejects a changed obsolete member and a candidate-managed symlink', () => {
        install(root, fixture(), 'A');
        const targetLock = fixture('B');
        targetLock.sources[source].pluginEntries = [];
        put(root, pluginPath, 'local edit');
        expectDiagnostic(() => validator.resolve({ targetLock, previousLock: fixture() }), 'invalid-previous-lock');
        fs.unlinkSync(path.join(root, pluginPath));
        fs.symlinkSync(path.join(root, 'skills.json'), path.join(root, pluginPath));
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock, previousLock: fixture() }), 'invalid-previous-lock');
        expect(snapshot(root)).toEqual(before);
    });

    test('rejects an unsafe candidate-only obsolete plugin path even when missing', () => {
        const previousLock = fixture();
        previousLock.sources[source].pluginEntries = [{ sourcePath: pluginPath, targetPath: 'README.md', hash: { sha256: digest('A'), executable: false } }];
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture('B'), previousLock }), 'unsafe-path');
        expect(snapshot(root)).toEqual(before);
    });

    test.each(['missing-skill', 'missing-shared', 'malformed-member', 'unsafe-source'] as const)('rejects %s metadata in candidate evidence', (kind) => {
        const previousLock = fixture();
        const meta = previousLock.sources[source];
        if (kind === 'missing-skill') {
            meta.skillEntries[0].hash = null;
        }
        if (kind === 'missing-shared') {
            meta.sharedEntries = [];
        }
        if (kind === 'malformed-member') {
            meta.skillEntries[0].hash = { treeSha256: digest('A'), files: [{ path: 'SKILL.md', sha256: 'bad' }] };
        }
        if (kind === 'unsafe-source') {
            meta.skillEntries[0].sourcePath = '../skills/alpha';
        }
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture('B'), previousLock }), kind === 'unsafe-source' ? 'unsafe-path' : 'invalid-lock');
        expect(snapshot(root)).toEqual(before);
    });

    test('validates v5 shared files without inventing executable expectations and stores null explicitly', () => {
        const previousLock = fixture('A', 5);
        install(root, previousLock, 'A');
        fs.chmodSync(path.join(root, sharedPath), 0o755);
        const candidate = validator.resolve({ targetLock: fixture('B', 5), previousLock });
        expect(candidate.baseline?.files.find(file => file.path === sharedPath)?.executable).toBeNull();
        promote(previousLock);
        expect(store.read()?.inventory.files.find(file => file.path === sharedPath)?.executable).toBeNull();
        const record = readState();
        expect(record.files.find(file => file.path === sharedPath)?.executable).toBeNull();
    });

    test('keeps target-matching files current and non-target content unproven without history', () => {
        install(root, fixture('B'), 'B');
        put(root, helperPath, 'A');
        const before = snapshot(root);
        const result = validator.resolve({ targetLock: fixture('B') });
        expect(result).toMatchObject({ origin: 'none', inspection: { status: 'conflict' } });
        expect(result.inspection.paths).toContainEqual(expect.objectContaining({ path: helperPath, state: 'unproven' }));
        expect(result.inspection.paths).toContainEqual(expect.objectContaining({ path: skillPath, state: 'current' }));
        expect(snapshot(root)).toEqual(before);
    });

    test('existing baseline A cannot be replaced by candidate C matching a local edit', () => {
        install(root, fixture(), 'A');
        promote();
        put(root, skillPath, 'C');
        const before = snapshot(root);
        expectDiagnostic(() => validator.resolve({ targetLock: fixture('B'), previousLock: fixture('C') }), 'previous-lock-with-baseline');
        expect(validator.resolve({ targetLock: fixture('B') })).toMatchObject({ origin: 'stored', inspection: { status: 'conflict' } });
        expect(snapshot(root)).toEqual(before);
    });

    test('stored baseline metadata survives a changed current lock and classifies obsolete files', () => {
        install(root, fixture(), 'A');
        promote();
        const targetLock = fixture('B');
        targetLock.sources[source].pluginEntries = [];
        const before = snapshot(root);
        const result = validator.resolve({ targetLock });
        expect(result.inspection).toMatchObject({ status: 'repairable' });
        expect(result.inspection.paths).toContainEqual(expect.objectContaining({ path: pluginPath, state: 'obsolete' }));
        expect(snapshot(root)).toEqual(before);
    });
});
