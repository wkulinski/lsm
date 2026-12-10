import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import ManifestStore from '../src/core/manifest/ManifestStore';
import GitRunner from '../src/core/git/GitRunner';
import SourceResolver from '../src/core/source/SourceResolver';
import Hashing from '../src/core/shared/Hashing';
import InstallationInventory from '../src/core/sync/InstallationInventory';
import InstallationInspector from '../src/core/sync/InstallationInspector';
import type { LockData, LockSourceMeta, SkillEntry, SkillTreeHash } from '../src/core/types';
import { createTempDir, writeJson } from './helpers';

const source = 'local/locked';
const skillContent = '---\nname: Alpha\ndescription: Test\n---\n# Alpha\n';
const sharedPath = '.agents/skills/_shared/common.txt';
const digest = (content: string): string => Hashing.sha256Buffer(Buffer.from(content));

function first<T>(entries: T[] | undefined): T {
    const entry = entries?.[0];
    if (!entry) {
        throw new Error('Expected a populated fixture inventory.');
    }
    return entry;
}

function forbidden(): never {
    throw new Error('Inspection attempted initialization or a source command.');
}

function skill(name = 'Alpha', directory = 'alpha'): SkillEntry & { hash: SkillTreeHash } {
    const files = [{ path: 'SKILL.md', sha256: digest(skillContent) }, { path: 'script.sh', sha256: digest('script') }];
    return { name, sourcePath: `.agents/skills/${directory}`, sharedFiles: [sharedPath], hash: { files, treeSha256: Hashing.hashFileEntries(files) } };
}

function fixture(): {
    manifest: { schemaVersion: number; agents: string[]; subagents: string[]; sources: { source: string; skills: string[]; subagents: string[] }[] };
    lock: LockData;
} {
    return {
        manifest: {
            schemaVersion: 2,
            agents: ['codex', 'cursor', 'claude-code'],
            subagents: ['opencode'],
            sources: [{ source, skills: ['alpha'], subagents: ['Advisor'] }],
        },
        lock: {
            schemaVersion: 6,
            agents: ['codex', 'cursor', 'claude-code'],
            subagents: ['opencode'],
            sources: {
                [source]: {
                    mode: 'explicit', listedAt: null,
                    skillEntries: [skill()],
                    subagentEntries: [{
                        name: 'Advisor', sourcePath: '.opencode/agent/advisor.md', targetPath: '.opencode/agents/advisor.md',
                        sharedFiles: [sharedPath], hash: { sha256: digest('advisor'), executable: false },
                    }],
                    pluginEntries: [{ sourcePath: '.opencode/plugins/nested/plugin.ts', targetPath: '.opencode/plugins/nested/plugin.ts', hash: { sha256: digest('plugin'), executable: false } }],
                    sharedEntries: [{ sourcePath: sharedPath, targetPath: sharedPath, hash: { sha256: digest('shared'), executable: true }, owners: ['skill:Alpha', 'subagent:Advisor'] }],
                    resolved: { requestedRef: null, defaultBranch: 'main', resolvedRef: 'main', resolvedCommit: 'a'.repeat(40), subpath: null, resolvedAt: null },
                },
            },
        },
    };
}

function put(root: string, filePath: string, content: string, mode = 0o644): void {
    const absolute = path.join(root, filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    fs.chmodSync(absolute, mode);
}

function install(root: string): void {
    ['.agents/skills', '.claude/skills'].forEach((directory) => {
        put(root, `${directory}/alpha/SKILL.md`, skillContent);
        put(root, `${directory}/alpha/script.sh`, 'script', 0o755);
        put(root, `${directory}/_shared/common.txt`, 'shared', 0o755);
    });
    put(root, '.opencode/agents/advisor.md', 'advisor');
    put(root, '.opencode/plugins/nested/plugin.ts', 'plugin');
}

function snapshot(root: string): unknown[] {
    const entries: unknown[] = [];
    const visit = (relative: string): void => {
        const absolute = path.join(root, relative);
        const stat = fs.lstatSync(absolute);
        entries.push({ path: relative, mode: stat.mode, content: stat.isFile() ? fs.readFileSync(absolute).toString('hex') : null });
        if (stat.isDirectory()) {
            fs.readdirSync(absolute).sort().forEach((name) => {
                visit(relative ? `${relative}/${name}` : name);
            });
        }
    };
    visit('');
    return entries;
}

function pluginInventory(root: string, contents: { [key: string]: string }): InstallationInventory {
    const { lock } = fixture();
    const meta = lock.sources[source];
    return InstallationInventory.fromLock(root, {
        ...lock,
        agents: [],
        sources: { [source]: { ...meta, skillEntries: [], subagentEntries: [], sharedEntries: [], pluginEntries: Object.entries(contents).map(([filePath, content]) => ({
            sourcePath: `.opencode/plugins/${filePath}`, targetPath: `.opencode/plugins/${filePath}`, hash: { sha256: digest(content), executable: false },
        })) } },
    });
}

describe('locked installation inspection', () => {
    let root: string;
    beforeEach(() => {
        root = createTempDir();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });

    function config(lock: unknown, manifest: unknown = fixture().manifest): void {
        writeJson(path.join(root, 'skills.json'), manifest);
        writeJson(path.join(root, 'skills.lock.json'), lock);
    }

    test('checks every family and deduplicated skill agent destination offline with no writes', async () => {
        const { manifest, lock } = fixture();
        config(lock, manifest);
        install(root);
        const before = snapshot(root);
        const ensure = vi.spyOn(ManifestStore.prototype, 'ensureFiles').mockImplementation(forbidden);
        const git = vi.spyOn(GitRunner.prototype, 'run').mockImplementation(forbidden);
        const resolve = vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(forbidden);
        const writes = [
            vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs, 'mkdirSync'), vi.spyOn(fs, 'renameSync'),
            vi.spyOn(fs, 'rmSync'), vi.spyOn(fs, 'unlinkSync'), vi.spyOn(fs, 'chmodSync'), vi.spyOn(fs, 'copyFileSync'),
        ];

        const result = await createManager({ cwd: root }).runCheckInstallation();

        expect(result).toMatchObject({ status: 'compliant', exitCode: 0, errors: [] });
        expect(result.paths).toHaveLength(8);
        expect(result.paths.every(entry => entry.state === 'current')).toBe(true);
        expect(result.paths.find(entry => entry.path === sharedPath)?.owners).toHaveLength(2);
        expect(result.paths.find(entry => entry.path === '.claude/skills/_shared/common.txt')?.owners).toHaveLength(1);
        expect(snapshot(root)).toEqual(before);
        [ensure, git, resolve, ...writes].forEach((spy) => {
            expect(spy).not.toHaveBeenCalled();
        });
    });

    test('returns every missing or unproven path without claiming local content is modified', async () => {
        config(fixture().lock);
        put(root, '.agents/skills/alpha/SKILL.md', 'local edit');
        put(root, '.opencode/plugins/nested/plugin.ts', 'another local edit');
        const result = await createManager({ cwd: root }).runCheckInstallation();
        expect(result.status).toBe('conflict');
        expect(result.paths.filter(entry => entry.state === 'missing')).toHaveLength(6);
        expect(result.paths.filter(entry => entry.state === 'unproven').map(entry => entry.path)).toEqual([
            '.agents/skills/alpha/SKILL.md', '.opencode/plugins/nested/plugin.ts',
        ]);
    });

    test('classifies wholly absent installation directories as repairable without creating them', async () => {
        config(fixture().lock);
        const before = snapshot(root);
        const result = await createManager({ cwd: root }).runCheckInstallation();
        expect(result).toMatchObject({ status: 'repairable', exitCode: 1, errors: [] });
        expect(result.paths).toHaveLength(8);
        expect(result.paths.every(entry => entry.state === 'missing')).toBe(true);
        expect(snapshot(root)).toEqual(before);
    });

    test('inspects subagent-only installations without requiring inactive skill shared hashes', async () => {
        const { manifest, lock } = fixture();
        manifest.agents = [];
        lock.agents = [];
        lock.sources[source].skillEntries[0].sharedFiles = ['.agents/skills/_shared/inactive.txt'];
        first(lock.sources[source].sharedEntries).owners = ['subagent:Advisor'];
        install(root);
        config(lock, manifest);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant', paths: [
            { path: sharedPath }, { path: '.opencode/agents/advisor.md' }, { path: '.opencode/plugins/nested/plugin.ts' },
        ] });
    });

    test('ignores executable drift for v5 shared files and skill members with unknown modes', async () => {
        const { lock, manifest } = fixture();
        const legacy: LockData = {
            ...lock, schemaVersion: 5, subagents: [],
            sources: { [source]: {
                mode: 'explicit', listedAt: null, skillEntries: [skill()], resolved: lock.sources[source].resolved,
                sharedFileHashes: [{ path: sharedPath, sha256: digest('shared') }],
            } },
        };
        config(legacy, { ...manifest, subagents: [], sources: [{ source, skills: ['alpha'] }] });
        install(root);
        expect(InstallationInventory.fromLock(root, legacy).files.every(file => file.executable === null)).toBe(true);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant' });
    });

    test('detects executable drift only where the raw lock recorded a mode', async () => {
        config(fixture().lock);
        install(root);
        fs.chmodSync(path.join(root, '.opencode/plugins/nested/plugin.ts'), 0o755);
        const result = await createManager({ cwd: root }).runCheckInstallation();
        expect(result.paths.filter(entry => entry.state !== 'current')).toMatchObject([
            { path: '.opencode/plugins/nested/plugin.ts', state: 'unproven' },
        ]);
    });

    const invalidMetadata: [string, (meta: LockSourceMeta) => unknown][] = [
        ['missing skill inventory', (meta): unknown => {
            const raw: { [key: string]: unknown } = { ...meta };
            delete raw.skillEntries;
            return raw;
        }],
        ['non-object skill entry', (meta): unknown => ({ ...meta, skillEntries: [null] })],
        ['unnamed entry before normalization can discard it', (meta): unknown => ({ ...meta, skillEntries: [{ ...skill(), name: '' }] })],
        ['missing skill hash', (meta): unknown => ({ ...meta, skillEntries: [{ ...skill(), hash: null }] })],
        ['missing hash file list', (meta): unknown => ({ ...meta, skillEntries: [{ ...skill(), hash: { treeSha256: digest('tree') } }] })],
        ['malformed SHA-256', (meta): unknown => ({ ...meta, pluginEntries: [{ ...first(meta.pluginEntries), hash: { sha256: 'bogus', executable: false } }] })],
        ['missing file digest', (meta): unknown => ({ ...meta, skillEntries: [{ ...skill(), hash: { ...skill().hash, files: [{ path: 'SKILL.md' }] } }] })],
        ['inconsistent tree digest', (meta): unknown => ({ ...meta, skillEntries: [{ ...skill(), hash: { ...skill().hash, treeSha256: digest('wrong') } }] })],
        ['duplicate skill file', (meta): unknown => ({ ...meta, skillEntries: [{ ...skill(), hash: { ...skill().hash, files: [skill().hash.files[0], skill().hash.files[0]] } }] })],
        ['missing shared hashes', (meta): unknown => ({ ...meta, sharedEntries: [] })],
        ['missing shared mode', (meta): unknown => ({ ...meta, sharedEntries: [{ ...first(meta.sharedEntries), hash: { sha256: digest('shared') } }] })],
        ['non-array plugins', (meta): unknown => ({ ...meta, pluginEntries: {} })],
        ['unnamed subagent', (meta): unknown => ({ ...meta, subagentEntries: [{ ...first(meta.subagentEntries), name: '' }] })],
        ['non-array subagents', (meta): unknown => ({ ...meta, subagentEntries: {} })],
        ['malformed legacy metadata hidden in v6', (meta): unknown => ({ ...meta, sharedFileHashes: [{ path: sharedPath, sha256: 'bad' }] })],
    ];
    invalidMetadata.forEach(([label, change]) => {
        test(`rejects ${label} before normalization`, async () => {
            const { lock } = fixture();
            config({ ...lock, sources: { [source]: change(lock.sources[source]) } });
            const before = snapshot(root);
            expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({
                status: 'error', errors: [{ code: 'invalid-lock' }], paths: [],
            });
            expect(snapshot(root)).toEqual(before);
        });
    });

    test('rejects missing legacy shared hashes', async () => {
        const { lock, manifest } = fixture();
        config({ ...lock, schemaVersion: 5, subagents: [], sources: { [source]: {
            mode: 'explicit', skillEntries: [skill()], resolved: lock.sources[source].resolved,
        } } }, { ...manifest, subagents: [], sources: [{ source, skills: ['alpha'] }] });
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'invalid-lock' }] });
    });

    test('rejects v5 subagent metadata before normalization can erase it', async () => {
        const { lock, manifest } = fixture();
        config({ ...lock, schemaVersion: 5, sources: {} }, { ...manifest, subagents: [], sources: [] });
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'invalid-lock' }] });
    });

    const selections = [
        { label: 'a stale explicit skill', skills: ['beta'], subagents: ['Advisor'], code: 'selection-mismatch' },
        { label: 'a stale explicit subagent', skills: ['alpha'], subagents: ['Other'], code: 'selection-mismatch' },
        { label: 'none instead of selected skills', skills: false, subagents: ['Advisor'], code: 'selection-mismatch' },
        { label: 'all instead of explicit skills', skills: true, subagents: ['Advisor'], code: 'selection-mismatch' },
        { label: 'none instead of selected subagents', skills: ['alpha'], subagents: false, code: 'selection-mismatch' },
        { label: 'unverifiable all-subagents mode', skills: ['alpha'], subagents: true, code: 'selection-unverifiable' },
    ];
    selections.forEach(({ label, skills, subagents, code }) => {
        test(`rejects ${label} offline`, async () => {
            const { manifest, lock } = fixture();
            config(lock, { ...manifest, sources: [{ source, skills, subagents }] });
            expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code }] });
        });
    });

    test('accepts a locked all-skills selection and rejects a later explicit-mode change', async () => {
        const { manifest, lock } = fixture();
        lock.sources[source].mode = 'all';
        install(root);
        config(lock, { ...manifest, sources: [{ source, skills: true, subagents: ['Advisor'] }] });
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant' });
        config(lock, manifest);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'selection-mismatch' }] });
    });

    test('accepts none selections with empty locked inventories', async () => {
        const { manifest, lock } = fixture();
        const meta = lock.sources[source];
        config({ ...lock, sources: { [source]: { ...meta, skillEntries: [], subagentEntries: [], sharedEntries: [], pluginEntries: [] } } }, {
            ...manifest, sources: [{ source, skills: false, subagents: false }],
        });
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant', paths: [] });
    });

    test('accepts supported directory aliases and rejects non-string raw selections', async () => {
        const { lock, manifest } = fixture();
        lock.sources[source].skillEntries[0].name = 'Declared Alpha';
        first(lock.sources[source].sharedEntries).owners = ['skill:Declared Alpha', 'subagent:Advisor'];
        install(root);
        config(lock, manifest); // directory alpha aliases a different declared name
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'compliant' });
        config(lock, { ...manifest, sources: [{ source, skills: [17], subagents: ['Advisor'] }] });
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error' });
    });

    test('rejects a matching plugin redirected outside its producer directory', async () => {
        const { lock } = fixture();
        first(lock.sources[source].pluginEntries).targetPath = 'unmanaged.txt';
        put(root, 'unmanaged.txt', 'plugin');
        config(lock);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'unsafe-path', path: 'unmanaged.txt' }] });
    });

    test('rejects traversal and kind-specific subagent shared destinations', async () => {
        const { lock } = fixture();
        lock.sources[source].skillEntries[0].sourcePath = '../skills/alpha';
        config(lock);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'unsafe-path' }] });
        const fresh = fixture().lock;
        first(fresh.sources[source].subagentEntries).targetPath = '.opencode/plugins/not-an-agent.md';
        config(fresh);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'unsafe-path' }] });
        const shared = fixture().lock;
        const outside = '.agents/skills/not-shared/file.txt';
        shared.sources[source].skillEntries[0].sharedFiles = [outside];
        first(shared.sources[source].subagentEntries).sharedFiles = [outside];
        first(shared.sources[source].sharedEntries).sourcePath = outside;
        first(shared.sources[source].sharedEntries).targetPath = outside;
        config(shared);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'unsafe-path' }] });
    });

    test('rejects traversal inside skill file inventories before touching disk', async () => {
        const { lock } = fixture();
        const files = [{ path: 'SKILL.md', sha256: digest(skillContent) }, { path: '../escape', sha256: digest('escape') }];
        lock.sources[source].skillEntries[0].hash = { files, treeSha256: Hashing.hashFileEntries(files) };
        config(lock);
        const before = snapshot(root);
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'unsafe-path', path: '../escape' }] });
        expect(snapshot(root)).toEqual(before);
    });

    test('rejects non-regular objects without trying to read their bytes', async () => {
        config(fixture().lock);
        install(root);
        const absolute = path.join(root, '.opencode/plugins/nested/plugin.ts');
        const lstat = fs.lstatSync;
        vi.spyOn(fs, 'lstatSync').mockImplementation((filePath) => {
            const stat = lstat(filePath);
            if (filePath === absolute) {
                stat.isFile = (): boolean => false;
            }
            return stat;
        });
        const read = vi.spyOn(fs, 'readFileSync');
        const result = await createManager({ cwd: root }).runCheckInstallation();
        expect(result.paths).toContainEqual(expect.objectContaining({ path: '.opencode/plugins/nested/plugin.ts', state: 'conflict' }));
        expect(read.mock.calls.some(call => call[0] === absolute)).toBe(false);
    });

    test('returns structured errors for malformed JSON, non-file configuration and symlinked configuration', async () => {
        config(fixture().lock);
        fs.writeFileSync(path.join(root, 'skills.lock.json'), '{broken');
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'invalid-input' }] });
        fs.unlinkSync(path.join(root, 'skills.lock.json'));
        fs.mkdirSync(path.join(root, 'skills.lock.json'));
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'invalid-input' }] });
        fs.rmdirSync(path.join(root, 'skills.lock.json'));
        fs.symlinkSync(path.join(root, 'skills.json'), path.join(root, 'skills.lock.json'));
        expect(await createManager({ cwd: root }).runCheckInstallation()).toMatchObject({ status: 'error', errors: [{ code: 'unsafe-path' }] });
    });

    test('reports parent symlinks and every other blocking file without following the link', async () => {
        config(fixture().lock);
        fs.mkdirSync(path.join(root, '.agents'));
        fs.symlinkSync(root, path.join(root, '.agents/skills'));
        put(root, '.opencode/plugins/nested/plugin.ts', 'unproven');
        const result = await createManager({ cwd: root }).runCheckInstallation();
        expect(result.status).toBe('error');
        expect(result.errors.some(entry => entry.code === 'unsafe-path' && entry.path === '.agents/skills')).toBe(true);
        expect(result.paths).toContainEqual(expect.objectContaining({ path: '.opencode/plugins/nested/plugin.ts', state: 'unproven' }));
        expect(result.paths).toContainEqual(expect.objectContaining({ path: '.agents/skills/alpha/SKILL.md', state: 'conflict' }));
    });

    test('permits shared declarations within one source and rejects ownership across sources', () => {
        const { lock } = fixture();
        const shared = InstallationInventory.fromLock(root, lock).files.find(file => file.path === sharedPath);
        expect(shared?.owners).toHaveLength(2);
        expect(shared?.sources).toEqual([{ source, sourcePath: sharedPath, resolvedCommit: 'a'.repeat(40) }]);
        lock.sources.other = { ...lock.sources[source], skillEntries: [skill('Beta', 'beta')], subagentEntries: [], pluginEntries: [], sharedEntries: [{
            sourcePath: sharedPath, targetPath: sharedPath, hash: { sha256: digest('shared'), executable: true }, owners: ['skill:Beta'],
        }] };
        const collision = `Managed destination collision at "${sharedPath}": "${source}" (${sharedPath}) and "other" (${sharedPath}).`;
        expect(() => InstallationInventory.fromLock(root, lock)).toThrow(collision);
        first(lock.sources.other.sharedEntries).hash.sha256 = digest('different');
        expect(() => InstallationInventory.fromLock(root, lock)).toThrow(collision);
        first(lock.sources.other.sharedEntries).hash = { sha256: digest('shared'), executable: false };
        expect(() => InstallationInventory.fromLock(root, lock)).toThrow(collision);
    });

    test('rejects incompatible file/directory targets within one lock', () => {
        expect(() => pluginInventory(root, { 'node': 'file', 'node/child': 'child' })).toThrow(
            /Managed destination collision at "\.opencode\/plugins\/node".*\(\.opencode\/plugins\/node\/child\)/,
        );
    });

    test('classifies validated internal baseline content and preserves all drift paths', () => {
        const baseline = pluginInventory(root, { old: 'before', changed: 'before', obsolete: 'before' });
        const target = pluginInventory(root, { old: 'after', changed: 'after', missing: 'after', unknown: 'after' });
        put(root, '.opencode/plugins/old', 'before');
        put(root, '.opencode/plugins/changed', 'local');
        put(root, '.opencode/plugins/obsolete', 'before');
        put(root, '.opencode/plugins/unknown', 'local');
        const result = new InstallationInspector().inspect({ root, target, baseline });
        expect(result.paths.map(entry => [path.basename(entry.path), entry.state])).toEqual([
            ['changed', 'modified'], ['missing', 'missing'], ['obsolete', 'obsolete'], ['old', 'outdated'], ['unknown', 'unproven'],
        ]);
    });

    test('treats a modified obsolete file as a conflict, not a removable baseline match', () => {
        const baseline = pluginInventory(root, { obsolete: 'before' });
        const target = pluginInventory(root, {});
        put(root, '.opencode/plugins/obsolete', 'local edit');
        expect(new InstallationInspector().inspect({ root, target, baseline })).toMatchObject({
            status: 'conflict', paths: [{ path: '.opencode/plugins/obsolete', state: 'modified' }],
        });
    });

    test('recognizes proven file-to-directory transitions, but not changed or unmanaged parents', () => {
        const baseline = pluginInventory(root, { node: 'before' });
        const target = pluginInventory(root, { 'node/child': 'after' });
        put(root, '.opencode/plugins/node', 'before');
        const inspector = new InstallationInspector();
        expect(inspector.inspect({ root, target, baseline })).toMatchObject({ status: 'repairable', paths: [
            { path: '.opencode/plugins/node', state: 'obsolete' }, { path: '.opencode/plugins/node/child', state: 'outdated' },
        ] });
        expect(inspector.inspect({ root, target }).paths).toContainEqual(expect.objectContaining({ path: '.opencode/plugins/node/child', state: 'conflict' }));
        put(root, '.opencode/plugins/node', 'local');
        expect(inspector.inspect({ root, target, baseline }).paths).toContainEqual(expect.objectContaining({ path: '.opencode/plugins/node/child', state: 'conflict' }));
    });

    test('recognizes proven directory-to-file transitions and reports every unmanaged blocker', () => {
        const baseline = pluginInventory(root, { 'node/child': 'before' });
        const target = pluginInventory(root, { node: 'after' });
        put(root, '.opencode/plugins/node/child', 'before');
        const inspector = new InstallationInspector();
        expect(inspector.inspect({ root, target, baseline })).toMatchObject({ status: 'repairable', paths: [
            { path: '.opencode/plugins/node', state: 'outdated' }, { path: '.opencode/plugins/node/child', state: 'obsolete' },
        ] });
        put(root, '.opencode/plugins/node/extra', 'unmanaged');
        put(root, '.opencode/plugins/node/other', 'unmanaged');
        const before = snapshot(root);
        const result = inspector.inspect({ root, target, baseline });
        expect(result.paths.filter(entry => entry.state === 'conflict').map(entry => entry.path)).toEqual([
            '.opencode/plugins/node', '.opencode/plugins/node/extra', '.opencode/plugins/node/other',
        ]);
        expect(snapshot(root)).toEqual(before);
    });

    test('never treats an unproven directory, empty unmanaged directory or symlink as transition evidence', () => {
        const baseline = pluginInventory(root, { 'node/child': 'before' });
        const target = pluginInventory(root, { node: 'after' });
        fs.mkdirSync(path.join(root, '.opencode/plugins/node'), { recursive: true });
        const inspector = new InstallationInspector();
        expect(inspector.inspect({ root, target }).paths[0].state).toBe('conflict');
        fs.mkdirSync(path.join(root, '.opencode/plugins/node/unmanaged'));
        fs.symlinkSync(root, path.join(root, '.opencode/plugins/node/link'));
        const result = inspector.inspect({ root, target, baseline });
        expect(result.paths.filter(entry => entry.state === 'conflict').map(entry => entry.path)).toEqual([
            '.opencode/plugins/node', '.opencode/plugins/node/link', '.opencode/plugins/node/unmanaged',
        ]);
    });
});
