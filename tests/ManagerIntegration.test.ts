import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import GitRunner from '../src/core/git/GitRunner';
import Hashing from '../src/core/shared/Hashing';
import PublishWorkspace from '../src/core/publish/PublishWorkspace';
import SourceResolver from '../src/core/source/SourceResolver';
import type { LockData, ResolvedSource } from '../src/core/types';
import { putRestoreFile, restoreSnapshot } from './fixtures/installationRestore';
import { createTempDir } from './helpers';

describe('manager integration', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    test('syncs skills and shared files from a local Git source', async () => {
        const root = createTempDir();
        const sourceDir = path.join(root, 'source');
        const workspaceDir = path.join(root, 'workspace');
        const sourceName = 'local/source';
        const resolvedSource: ResolvedSource = {
            ok: true,
            handler: 'github',
            provider: 'github',
            url: sourceDir,
            ref: null,
            subpath: null,
            webUrl: sourceDir,
        };

        try {
            createSourceRepository(sourceDir);
            fs.mkdirSync(workspaceDir, { recursive: true });
            fs.writeFileSync(path.join(workspaceDir, 'skills.json'), JSON.stringify({
                schemaVersion: 2,
                agents: ['codex'],
                sources: [{ source: sourceName, skills: true }],
            }), 'utf8');
            fs.writeFileSync(path.join(workspaceDir, 'skills.lock.json'), JSON.stringify({
                schemaVersion: 5,
                generatedAt: new Date().toISOString(),
                agents: [],
                sources: {},
            }), 'utf8');
            vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(resolvedSource);

            const result = await createManager({ cwd: workspaceDir }).runSync({ update: true });

            expect(result).toMatchObject({
                status: 'completed',
                exitCode: 0,
                lockWritten: true,
            });
            expect(fs.readFileSync(path.join(workspaceDir, '.agents', 'skills', 'example', 'SKILL.md'), 'utf8')).toContain('# Example');
            expect(fs.readFileSync(path.join(workspaceDir, '.agents', 'skills', 'shared', 'config.json'), 'utf8')).toBe('{"enabled":true}\n');

            const lock = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'skills.lock.json'), 'utf8')) as {
                schemaVersion: number;
                agents: string[];
                sources: { [key: string]: { skillEntries: { name: string; sourcePath: string; sharedFiles: string[] }[] } };
            };
            expect(lock.schemaVersion).toBe(6);
            expect(lock.agents).toEqual(['codex']);
            expect(lock.sources[sourceName].skillEntries).toMatchObject([{
                name: 'Example',
                sourcePath: '.agents/skills/example',
                sharedFiles: ['.agents/skills/shared/config.json'],
            }]);

            // Inspection must work after the only source repository is gone.
            fs.rmSync(sourceDir, { recursive: true, force: true });
            vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(() => {
                throw new Error('Source unavailable');
            });
            const git = vi.spyOn(GitRunner.prototype, 'run').mockImplementation(() => {
                throw new Error('Source commands forbidden');
            });
            const beforeLock = fs.readFileSync(path.join(workspaceDir, 'skills.lock.json'), 'utf8');
            const beforeSkill = fs.readFileSync(path.join(workspaceDir, '.agents/skills/example/SKILL.md'), 'utf8');
            expect(await createManager({ cwd: workspaceDir }).runCheckInstallation()).toMatchObject({ status: 'compliant', exitCode: 0, errors: [] });
            expect(git).not.toHaveBeenCalled();
            expect(fs.readFileSync(path.join(workspaceDir, 'skills.lock.json'), 'utf8')).toBe(beforeLock);
            expect(fs.readFileSync(path.join(workspaceDir, '.agents/skills/example/SKILL.md'), 'utf8')).toBe(beforeSkill);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('installs mixed explicit selections flat, keeps pinned paths and restores missing members', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const clean = path.join(root, 'clean');
        const upstream = 'skills/productivity/grilling';
        const member = 'examples/input.txt';
        const sourceName = 'local/mixed';
        const agents = ['claude-code', 'codex'];
        const sources = [{ source: sourceName, skills: ['direct', 'grilling'] }];

        try {
            writeSourceSkill(source, 'skills/direct', 'Direct');
            writeSourceSkill(source, upstream, 'Grilling Guide');
            putRestoreFile(source, `${upstream}/${member}`, 'pinned\n');
            initializeSourceRepository(source);
            const pinned = new GitRunner().run(source, ['rev-parse', 'HEAD']).stdout.trim();
            const expectedHash = Hashing.hashDirectory(path.join(source, upstream));
            mockSources({ [sourceName]: source });
            writeManifest(workspace, agents, sources);

            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed', exitCode: 0 });
            expect(readLock(workspace).sources[sourceName]).toMatchObject({
                resolved: { resolvedCommit: pinned },
                skillEntries: [
                    { sourcePath: 'skills/direct' },
                    { name: 'Grilling Guide', sourcePath: upstream, hash: expectedHash },
                ],
            });
            for (const agentRoot of ['.agents/skills', '.claude/skills']) {
                expect(fs.readFileSync(path.join(workspace, agentRoot, 'grilling', member), 'utf8')).toBe('pinned\n');
                expect(fs.existsSync(path.join(workspace, agentRoot, 'direct/SKILL.md'))).toBe(true);
                expect(fs.existsSync(path.join(workspace, agentRoot, 'productivity'))).toBe(false);
            }
            expect(await manager.runCheckInstallation()).toMatchObject({ status: 'compliant', exitCode: 0 });

            putRestoreFile(source, `${upstream}/${member}`, 'updated\n');
            commitSourceRepository(source, 'update grouped member');
            writeManifest(clean, agents, sources);
            fs.copyFileSync(path.join(workspace, 'skills.lock.json'), path.join(clean, 'skills.lock.json'));
            const cleanManager = createManager({ cwd: clean });
            expect(await cleanManager.runSync()).toMatchObject({ status: 'completed', exitCode: 0, lockWritten: false });
            const local = path.join(clean, '.claude/skills/grilling', member);
            expect(fs.readFileSync(local, 'utf8')).toBe('pinned\n');
            fs.unlinkSync(local);
            expect(await cleanManager.runRestoreInstallation()).toMatchObject({ exitCode: 0 });
            expect(fs.readFileSync(local, 'utf8')).toBe('pinned\n');
            expect(await cleanManager.runCheckInstallation()).toMatchObject({ status: 'compliant' });

            expect(await cleanManager.runSync({ update: true })).toMatchObject({ status: 'completed', exitCode: 0 });
            expect(fs.readFileSync(local, 'utf8')).toBe('updated\n');
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([
        { secondSource: false, secondName: 'demo' },
        { secondSource: false, secondName: 'another' },
        { secondSource: true, secondName: 'demo' },
    ])('rejects skills that flatten to the same directory ($secondSource, $secondName)', async ({ secondSource, secondName }) => {
        const root = createTempDir();
        const first = path.join(root, 'first');
        const second = secondSource ? path.join(root, 'second') : first;
        const workspace = path.join(root, 'workspace');

        try {
            writeSourceSkill(first, 'skills/a/demo', 'demo');
            writeSourceSkill(second, 'skills/b/demo', secondName);
            initializeSourceRepository(first);
            if (secondSource) {
                initializeSourceRepository(second);
            }

            const sources: Parameters<typeof writeManifest>[2] = secondSource
                ? [{ source: 'local/first', skills: true }, { source: 'local/second', skills: true }]
                : [{ source: 'local/first', skills: true }];
            mockSources({ 'local/first': first, 'local/second': second });
            writeManifest(workspace, ['codex'], sources);
            putRestoreFile(workspace, '.agents/skills/unmanaged/note.txt', 'leave alone');
            const before = restoreSnapshot(workspace);

            for (const force of [false, true]) {
                await expectSyncCollision(workspace, { update: true, force }, [
                    '.agents/skills/demo', 'local/first', 'skills/a/demo', secondSource ? 'local/second' : 'local/first', 'skills/b/demo',
                ]);
                expect(restoreSnapshot(workspace)).toEqual(before);
                expect(fs.existsSync(path.join(workspace, 'skills.lock.json'))).toBe(false);
            }
            if (!secondSource && secondName === 'demo') {
                writeManifest(workspace, ['codex'], [{ source: 'local/first', skills: [] }]);
                expect(await createManager({ cwd: workspace }).runSync({ update: true })).toMatchObject({ status: 'completed' });
                expect(readLock(workspace).sources['local/first'].skillEntries).toEqual([]);
                expect(fs.existsSync(path.join(workspace, '.agents/skills/demo'))).toBe(false);
            }
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([
        { skills: true as const },
        { skills: ['foo'] },
    ])('ignores a mirror of a selected skill in another skills root ($skills)', async ({ skills }) => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');

        try {
            writeSourceSkill(source, 'skills/foo', 'foo');
            writeSourceSkill(source, '.claude/skills/foo', 'foo');
            initializeSourceRepository(source);
            mockSources({ 'local/source': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/source', skills }]);

            expect(await createManager({ cwd: workspace }).runSync({ update: true })).toMatchObject({ status: 'completed', exitCode: 0 });
            expect(readLock(workspace).sources['local/source'].skillEntries.map(entry => entry.sourcePath)).toEqual(['skills/foo']);
            const lockBefore = fs.readFileSync(path.join(workspace, 'skills.lock.json'), 'utf8');

            fs.rmSync(path.join(workspace, '.agents'), { recursive: true, force: true });
            expect(await createManager({ cwd: workspace }).runSync()).toMatchObject({ status: 'completed', exitCode: 0, lockWritten: false });
            expect(fs.readFileSync(path.join(workspace, '.agents/skills/foo/SKILL.md'), 'utf8')).toContain('# foo');
            expect(fs.readFileSync(path.join(workspace, 'skills.lock.json'), 'utf8')).toBe(lockBefore);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([
        { grouped: true, sameSource: true, file: 'ref.txt' },
        { grouped: true, sameSource: false, file: 'ref.txt' },
        { grouped: false, sameSource: false, file: 'notes.md' },
    ])('rejects another origin inside a skill directory ($grouped, $sameSource)', async ({ grouped, sameSource, file }) => {
        const root = createTempDir();
        const first = path.join(root, 'first');
        const second = sameSource ? first : path.join(root, 'second');
        const workspace = path.join(root, 'workspace');
        const firstWorkspace = path.join(root, 'only-first');
        const secondWorkspace = path.join(root, 'only-second');
        const directory = grouped ? 'skills/a/tool' : 'skills/tool';
        const tool = { source: 'local/first', skills: ['tool'] };
        const keeper = { source: sameSource ? 'local/first' : 'local/second', skills: ['keeper'] };

        try {
            writeSourceSkill(first, directory, 'tool');
            if (grouped) {
                putRestoreFile(first, `${directory}/${file}`, 'member bytes');
            }
            writeSourceSkill(second, 'skills/keeper', 'keeper', [`tool/${file}`]);
            putRestoreFile(second, `skills/tool/${file}`, 'shared bytes');
            initializeSourceRepository(first);
            if (!sameSource) {
                initializeSourceRepository(second);
            }

            mockSources({ 'local/first': first, 'local/second': second });
            const sources = sameSource ? [{ source: tool.source, skills: ['tool', 'keeper'] }] : [tool, keeper];
            writeManifest(workspace, ['codex'], sources);
            if (!grouped) {
                // Assemble an older lock from separately valid selections. Earlier versions allowed this combination.
                writeManifest(firstWorkspace, ['codex'], [tool]);
                writeManifest(secondWorkspace, ['codex'], [keeper]);
                expect(await createManager({ cwd: firstWorkspace }).runSync({ update: true })).toMatchObject({ status: 'completed' });
                expect(await createManager({ cwd: secondWorkspace }).runSync({ update: true })).toMatchObject({ status: 'completed' });
                const firstLock = readLock(firstWorkspace);
                putRestoreFile(workspace, 'skills.lock.json', JSON.stringify({
                    ...firstLock,
                    sources: { ...firstLock.sources, ...readLock(secondWorkspace).sources },
                }));
                fs.cpSync(path.join(firstWorkspace, '.agents'), path.join(workspace, '.agents'), { recursive: true });
                fs.cpSync(path.join(secondWorkspace, '.agents'), path.join(workspace, '.agents'), { recursive: true });
            }
            else {
                putRestoreFile(workspace, 'skills.lock.json', '{"schemaVersion":6,"agents":[],"sources":{}}\n');
                putRestoreFile(workspace, '.agents/skills/unmanaged/note.txt', 'leave alone');
            }

            const before = restoreSnapshot(workspace);
            const expected = [`.agents/skills/tool/${file}`, tool.source, directory, keeper.source, `skills/tool/${file}`];
            const modes = grouped ? [true] : [true, false];
            const attempts = modes.flatMap(update => [false, true].map(force => ({ update, force })));
            for (const options of attempts) {
                await expectSyncCollision(workspace, options, expected);
                expect(restoreSnapshot(workspace)).toEqual(before);
            }
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('keeps a skill member after its shared declaration is retired', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const localMember = path.join(workspace, '.agents/skills/tool/ref.txt');

        try {
            writeSourceSkill(source, 'skills/tool', 'tool', ['tool/ref.txt']);
            putRestoreFile(source, 'skills/tool/ref.txt', 'original');
            initializeSourceRepository(source);
            mockSources({ 'local/tool': source });
            writeManifest(workspace, ['codex', 'cursor'], [{ source: 'local/tool', skills: true }]);

            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            expect(readLock(workspace).sources['local/tool'].sharedEntries).toHaveLength(1);
            writeSourceSkill(source, 'skills/tool', 'tool');
            putRestoreFile(source, 'skills/tool/ref.txt', 'new member');
            commitSourceRepository(source, 'retire shared ownership');

            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed', shared: { removedFiles: 0 } });
            expect(fs.readFileSync(localMember, 'utf8')).toBe('new member');
            expect(readLock(workspace).sources['local/tool']).toMatchObject({
                sharedEntries: [],
                skillEntries: [{ hash: Hashing.hashDirectory(path.dirname(localMember)) }],
            });
            expect(await manager.runCheckInstallation()).toMatchObject({ status: 'compliant' });
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('prunes by physical ownership when a skill moves, is replaced, or loses an agent', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const sources = [{ source: 'local/tools', skills: ['tool', 'keeper', 'moving'] }];
        const originalAgents = ['claude-code', 'codex', 'cursor'];

        try {
            writeSourceSkill(source, 'skills/tool', 'tool');
            putRestoreFile(source, 'skills/tool/ref.txt', 'keep shared');
            writeSourceSkill(source, 'skills/keeper', 'keeper', ['tool/ref.txt']);
            writeSourceSkill(source, 'skills/old-name', 'moving');
            initializeSourceRepository(source);
            mockSources({ 'local/tools': source });
            writeManifest(workspace, originalAgents, sources);
            const manager = createManager({ cwd: workspace });

            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            fs.renameSync(path.join(source, 'skills/old-name'), path.join(source, 'skills/new-name'));
            commitSourceRepository(source, 'move skill');
            writeManifest(workspace, ['codex'], [{ source: 'local/tools', skills: ['keeper', 'moving'] }]);
            const extra = path.join(workspace, '.agents/skills/tool/local.txt');
            fs.writeFileSync(extra, 'unmanaged');
            const before = restoreSnapshot(workspace);
            const rejected = await manager.runSync({ update: true, confirmLocalChanges: () => false });
            expect(rejected, JSON.stringify(rejected)).toMatchObject({ status: 'cancelled' });
            expect(restoreSnapshot(workspace)).toEqual(before);
            fs.unlinkSync(extra);

            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            expect(fs.existsSync(path.join(workspace, '.claude/skills/keeper/SKILL.md'))).toBe(false);
            expect(fs.existsSync(path.join(workspace, '.claude/skills/tool/ref.txt'))).toBe(false);
            expect(fs.existsSync(path.join(workspace, '.agents/skills/tool/SKILL.md'))).toBe(false);
            expect(fs.readFileSync(path.join(workspace, '.agents/skills/tool/ref.txt'), 'utf8')).toBe('keep shared');
            expect(fs.existsSync(path.join(workspace, '.agents/skills/old-name'))).toBe(false);
            expect(fs.existsSync(path.join(workspace, '.agents/skills/new-name/SKILL.md'))).toBe(true);
            expect(await manager.runCheckInstallation()).toMatchObject({ status: 'compliant' });

            fs.rmSync(path.join(source, 'skills/new-name'), { recursive: true });
            writeSourceSkill(source, 'skills/other/new-name', 'replacement');
            commitSourceRepository(source, 'replace skill at the same local destination');
            writeManifest(workspace, ['codex'], [{ source: 'local/tools', skills: ['keeper', 'replacement'] }]);
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            expect(fs.readFileSync(path.join(workspace, '.agents/skills/new-name/SKILL.md'), 'utf8')).toContain('name: replacement');
            expect(await manager.runCheckInstallation()).toMatchObject({ status: 'compliant' });
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('selects a nested skill by directory alias without validating unrelated deep candidates', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');

        try {
            writeSourceSkill(source, 'skills/direct', 'direct');
            writeSourceSkill(source, 'skills/group/grouped', 'grouped-name');
            writeSourceSkill(source, 'examples/broken', 'broken', ['missing.txt']);
            initializeSourceRepository(source);
            mockSources({ 'local/tools': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/tools', skills: ['direct', 'grouped'] }]);
            const manager = createManager({ cwd: workspace });

            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            expect(await manager.runSync()).toMatchObject({ status: 'completed', lockWritten: false });
            expect(fs.existsSync(path.join(workspace, '.agents/skills/grouped/SKILL.md'))).toBe(true);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([
        { legacy: true, withoutHashes: false, error: 'the lock does not establish its installation directory' },
        { legacy: false, withoutHashes: true, error: 'the lock has no managed file hashes' },
    ])('preserves the workspace when removal lacks ownership evidence ($legacy, $withoutHashes)', async ({ legacy, withoutHashes, error }) => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const sourceName = 'local/tools';

        try {
            writeSourceSkill(source, 'skills/g/tool', 'tool');
            initializeSourceRepository(source);
            mockSources({ [sourceName]: source });
            writeManifest(workspace, ['codex'], [{ source: sourceName, skills: true }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });

            const lockFile = path.join(workspace, 'skills.lock.json');
            const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as LockData;
            if (legacy) {
                delete lock.skillLayout;
                const flat = path.join(workspace, '.agents/skills/tool');
                fs.cpSync(flat, path.join(workspace, '.agents/skills/g/tool'), { recursive: true });
            }
            if (withoutHashes) {
                lock.sources[sourceName].skillEntries[0].hash = null;
            }
            fs.writeFileSync(lockFile, JSON.stringify(lock));
            writeManifest(workspace, ['codex'], []);
            const before = restoreSnapshot(workspace);

            const result = await manager.runSync({ update: true, force: true });
            expect(result).toMatchObject({ status: 'error' });
            expect(result).toHaveProperty('error', expect.stringContaining(error));
            expect(restoreSnapshot(workspace)).toEqual(before);
            expect(fs.readFileSync(lockFile, 'utf8')).toBe(JSON.stringify(lock));
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('prunes a flat grouped skill and its shared file while preserving the agent skills root', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const skillsRoot = path.join(workspace, '.agents/skills');

        try {
            writeSourceSkill(source, 'skills/g/tool', 'tool', ['ref.txt']);
            putRestoreFile(source, 'skills/ref.txt', 'reference');
            initializeSourceRepository(source);
            mockSources({ 'local/tools': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/tools', skills: true }]);
            fs.mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
            const manager = createManager({ cwd: workspace });

            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            writeManifest(workspace, ['codex'], []);
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed', removal: { prunedSkills: 1 } });
            expect(fs.readdirSync(skillsRoot)).toEqual([]);
            expect(fs.statSync(skillsRoot).mode & 0o777).toBe(0o700);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('keeps locked sync on the recorded commit until update is requested', async () => {
        const root = createTempDir();
        const sourceDir = path.join(root, 'source');
        const workspaceDir = path.join(root, 'workspace');
        const sourceName = 'local/source';
        const resolvedSource: ResolvedSource = {
            ok: true,
            handler: 'github',
            provider: 'github',
            url: sourceDir,
            ref: null,
            subpath: null,
            webUrl: sourceDir,
        };

        try {
            createSourceRepository(sourceDir);
            fs.mkdirSync(workspaceDir, { recursive: true });
            fs.writeFileSync(path.join(workspaceDir, 'skills.json'), JSON.stringify({
                schemaVersion: 2,
                agents: ['codex'],
                sources: [{ source: sourceName, skills: true }],
            }), 'utf8');
            fs.writeFileSync(path.join(workspaceDir, 'skills.lock.json'), JSON.stringify({
                schemaVersion: 5,
                agents: [],
                sources: {},
            }), 'utf8');
            vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(resolvedSource);

            const manager = createManager({ cwd: workspaceDir });
            await expect(manager.runSync({ update: true })).resolves.toMatchObject({
                status: 'completed',
                lockWritten: true,
            });

            const localSkillPath = path.join(workspaceDir, '.agents', 'skills', 'example', 'SKILL.md');
            const lockPath = path.join(workspaceDir, 'skills.lock.json');
            const initialLock = fs.readFileSync(lockPath, 'utf8');
            const updatedSkill = [
                '---',
                'name: Example',
                'description: Example skill',
                'shared_files:',
                '  - shared/config.json',
                '---',
                '',
                '# Updated upstream',
                '',
            ].join('\n');
            fs.writeFileSync(path.join(sourceDir, '.agents', 'skills', 'example', 'SKILL.md'), updatedSkill, 'utf8');
            commitSourceRepository(sourceDir, 'update upstream skill');

            await expect(manager.runSync()).resolves.toMatchObject({
                status: 'completed',
                lockWritten: false,
                preflight: { conflicts: [] },
            });
            expect(fs.readFileSync(localSkillPath, 'utf8')).not.toBe(updatedSkill);
            expect(fs.readFileSync(lockPath, 'utf8')).toBe(initialLock);

            await expect(manager.runRestoreInstallation()).resolves.toMatchObject({ status: 'completed', changes: [], baselineWritten: true });
            fs.unlinkSync(localSkillPath);
            await expect(manager.runRestoreInstallation()).resolves.toMatchObject({ status: 'completed', recoveryPending: false });
            expect(fs.readFileSync(localSkillPath, 'utf8')).not.toBe(updatedSkill);
            expect(fs.readFileSync(lockPath, 'utf8')).toBe(initialLock);

            await expect(manager.runSync({ update: true })).resolves.toMatchObject({
                status: 'completed',
                lockWritten: true,
            });
            expect(fs.readFileSync(localSkillPath, 'utf8')).toBe(updatedSkill);
            expect(fs.readFileSync(lockPath, 'utf8')).not.toBe(initialLock);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30000);

    test('keeps the installed skill and lock after a transient write failure and recovers on retry', async () => {
        const root = createTempDir();
        const sourceDir = path.join(root, 'source');
        const workspaceDir = path.join(root, 'workspace');
        const sourceName = 'local/source';
        const resolvedSource: ResolvedSource = {
            ok: true,
            handler: 'github',
            provider: 'github',
            url: sourceDir,
            ref: null,
            subpath: null,
            webUrl: sourceDir,
        };

        try {
            createSourceRepository(sourceDir);
            fs.mkdirSync(workspaceDir, { recursive: true });
            fs.writeFileSync(path.join(workspaceDir, 'skills.json'), JSON.stringify({
                schemaVersion: 2,
                agents: ['codex'],
                sources: [{ source: sourceName, skills: true }],
            }), 'utf8');
            fs.writeFileSync(path.join(workspaceDir, 'skills.lock.json'), JSON.stringify({
                schemaVersion: 5,
                agents: [],
                sources: {},
            }), 'utf8');
            vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(resolvedSource);

            const manager = createManager({ cwd: workspaceDir });
            await expect(manager.runSync({ update: true })).resolves.toMatchObject({ status: 'completed' });

            const skillDir = path.join(workspaceDir, '.agents', 'skills', 'example');
            const localSkillPath = path.join(skillDir, 'SKILL.md');
            const lockPath = path.join(workspaceDir, 'skills.lock.json');
            const initialSkill = fs.readFileSync(localSkillPath, 'utf8');
            const initialLock = fs.readFileSync(lockPath, 'utf8');
            const updatedSkill = initialSkill.replace('# Example', '# Updated upstream');
            fs.writeFileSync(path.join(sourceDir, '.agents', 'skills', 'example', 'SKILL.md'), updatedSkill, 'utf8');
            commitSourceRepository(sourceDir, 'update upstream skill');

            const originalWrite = fs.writeFileSync;
            let failuresLeft = 1;
            vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
                if (failuresLeft > 0 && String(file).includes('.lsm-swap-') && String(file).endsWith('SKILL.md')) {
                    failuresLeft -= 1;
                    throw new Error('transient write failure');
                }
                ;(originalWrite as (...args: unknown[]) => void)(file, ...rest);
            }) as typeof fs.writeFileSync);

            await expect(manager.runSync({ update: true })).resolves.toMatchObject({
                status: 'add-failed',
                exitCode: 1,
            });
            expect(fs.readFileSync(localSkillPath, 'utf8')).toBe(initialSkill);
            expect(fs.readFileSync(lockPath, 'utf8')).toBe(initialLock);
            expect(fs.readdirSync(path.join(workspaceDir, '.agents')).filter(name => name.startsWith('.lsm-swap-'))).toEqual([]);

            await expect(manager.runSync({ update: true })).resolves.toMatchObject({
                status: 'completed',
                exitCode: 0,
                lockWritten: true,
            });
            expect(fs.readFileSync(localSkillPath, 'utf8')).toBe(updatedSkill);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }, 30000);

    test('syncs published local changes without a false conflict', async () => {
        const root = createTempDir();
        const sourceDir = path.join(root, 'source');
        const workspaceDir = path.join(root, 'workspace');
        const sourceName = 'local/source';
        const resolvedSource: ResolvedSource = {
            ok: true,
            handler: 'github',
            provider: 'github',
            url: sourceDir,
            ref: null,
            subpath: null,
            webUrl: sourceDir,
        };

        try {
            createSourceRepository(sourceDir);
            fs.mkdirSync(workspaceDir, { recursive: true });
            fs.writeFileSync(path.join(workspaceDir, 'skills.json'), JSON.stringify({
                schemaVersion: 2,
                agents: ['codex'],
                sources: [{ source: sourceName, skills: true }],
            }), 'utf8');
            fs.writeFileSync(path.join(workspaceDir, 'skills.lock.json'), JSON.stringify({
                schemaVersion: 5,
                generatedAt: new Date().toISOString(),
                agents: [],
                sources: {},
            }), 'utf8');
            vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(resolvedSource);

            const manager = createManager({ cwd: workspaceDir });
            const initialSync = await manager.runSync({ update: true });
            expect(initialSync.status).toBe('completed');

            const localSkillPath = path.join(workspaceDir, '.agents', 'skills', 'example', 'SKILL.md');
            const localSharedPath = path.join(workspaceDir, '.agents', 'skills', 'shared', 'config.json');
            const publishedSkill = [
                '---',
                'name: Example',
                'description: Example skill',
                'shared_files:',
                '  - shared/config.json',
                '---',
                '',
                '# Published',
                '',
            ].join('\n');
            fs.writeFileSync(localSkillPath, publishedSkill, 'utf8');
            fs.writeFileSync(localSharedPath, '{"enabled":false}\n', 'utf8');

            fs.writeFileSync(path.join(sourceDir, '.agents', 'skills', 'example', 'SKILL.md'), publishedSkill, 'utf8');
            fs.writeFileSync(path.join(sourceDir, '.agents', 'skills', 'shared', 'config.json'), '{"enabled":false}\n', 'utf8');
            commitSourceRepository(sourceDir, 'published local changes');

            const result = await manager.runSync({ update: true });

            expect(result).toMatchObject({
                status: 'completed',
                exitCode: 0,
                lockWritten: true,
                preflight: {
                    ok: true,
                    conflicts: [],
                },
            });
            expect(fs.readFileSync(localSkillPath, 'utf8')).toBe(publishedSkill);
            expect(fs.readFileSync(localSharedPath, 'utf8')).toBe('{"enabled":false}\n');
            const lock = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'skills.lock.json'), 'utf8')) as {
                sources: {
                    [key: string]: {
                        skillEntries: { hash: { treeSha256: string } }[];
                        sharedEntries: { targetPath: string; hash: { sha256: string } }[];
                    };
                };
            };
            expect(lock.sources[sourceName].skillEntries[0].hash.treeSha256).toEqual(expect.any(String));
            expect(lock.sources[sourceName].sharedEntries).toHaveLength(1);
            expect(lock.sources[sourceName].sharedEntries[0].targetPath).toBe('.agents/skills/shared/config.json');
            expect(lock.sources[sourceName].sharedEntries[0].hash.sha256).toEqual(expect.any(String));
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('publishes grouped edits and ordinary additions from the exact flat directories', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');

        try {
            writeSourceSkill(source, 'skills/first/z', 'alpha');
            writeSourceSkill(source, 'skills/second/alpha', 'beta');
            initializeSourceRepository(source);
            mockSources({ 'local/crossed': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/crossed', skills: true }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });

            const options = { source: 'local/crossed', dryRun: true, createPr: false };
            expect(await manager.runPublish(options)).toMatchObject({ status: 'completed', result: { changedFiles: [] } });
            fs.appendFileSync(path.join(workspace, '.agents/skills/z/SKILL.md'), 'Local edit\n');
            expect(await manager.runPublish(options)).toMatchObject({
                status: 'completed',
                result: { changedFiles: [{ status: 'M', path: 'skills/first/z/SKILL.md' }] },
            });
            putRestoreFile(workspace, '.agents/skills/z/examples/new.txt', 'New file inside the skill');
            expect(await manager.runPublish(options)).toMatchObject({
                status: 'completed',
                result: {
                    changedFiles: [
                        { status: 'M', path: 'skills/first/z/SKILL.md' },
                        { status: 'A', path: 'skills/first/z/examples/new.txt' },
                    ],
                },
            });
            const present = await manager.runPublish({ ...options, removeSkills: ['alpha'] });
            expect(present.status).toBe('error');
            expect(present).toHaveProperty('details', expect.stringContaining('is still present locally'));
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('publishes a single shared-copy edit and coalesces matching edits before staging', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const upstream = 'skills/group/tool/ref.txt';
        const skillCopy = path.join(workspace, '.agents/skills/tool/ref.txt');
        const sharedCopy = path.join(workspace, '.agents/skills/group/tool/ref.txt');

        try {
            writeSourceSkill(source, 'skills/group/tool', 'tool', ['group/tool/ref.txt']);
            putRestoreFile(source, upstream, 'locked content');
            initializeSourceRepository(source);
            mockSources({ 'local/grouped': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/grouped', skills: true }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });

            const expected = { status: 'completed', result: { changedFiles: [{ status: 'M', path: upstream }] } };
            const options = { source: 'local/grouped', dryRun: true, createPr: false };
            expect(await manager.runPublish(options)).toMatchObject({ status: 'completed', result: { changedFiles: [] } });
            fs.writeFileSync(skillCopy, 'edited in the skill');
            expect(await manager.runPublish(options)).toMatchObject(expected);
            fs.writeFileSync(skillCopy, 'locked content');
            fs.writeFileSync(sharedCopy, 'edited in the shared copy');
            expect(await manager.runPublish(options)).toMatchObject(expected);
            fs.writeFileSync(skillCopy, 'edited in the shared copy');
            expect(await manager.runPublish(options)).toMatchObject(expected);

            const stage = vi.spyOn(PublishWorkspace.prototype, 'stagePublishPlan');
            fs.writeFileSync(skillCopy, 'different edit in the skill');
            const rejected = await manager.runPublish({ ...options, dryRun: false });
            expect(rejected.status).toBe('error');
            expect(rejected).toHaveProperty('details', expect.stringContaining(`Conflicting local copies for upstream file "${upstream}"`));
            if (rejected.status === 'error') {
                expect(rejected.details).toEqual(expect.stringContaining(skillCopy));
                expect(rejected.details).toEqual(expect.stringContaining(sharedCopy));
            }
            expect(stage).not.toHaveBeenCalled();
            expect(fs.readFileSync(path.join(source, upstream), 'utf8')).toBe('locked content');
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each(['tool', 'group/tool'])('publishes the executable bit from the edited %s copy', async (localDirectory) => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const upstream = 'skills/group/tool/run.sh';
        const content = '#!/bin/sh\nprintf "fixture\\n"\n';
        const branch = 'publish-test/executable-copy';

        try {
            configurePublishIdentity(root);
            writeSourceSkill(source, 'skills/group/tool', 'tool', ['group/tool/run.sh']);
            putRestoreFile(source, upstream, content);
            initializeSourceRepository(source);
            mockSources({ 'local/grouped': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/grouped', skills: true }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });

            fs.chmodSync(path.join(workspace, '.agents/skills', localDirectory, 'run.sh'), 0o755);
            expect(await manager.runPublish({ source: 'local/grouped', branch, createPr: false })).toMatchObject({
                status: 'completed',
                result: { branch, changedFiles: [{ status: 'M', path: upstream }] },
            });

            const git = new GitRunner();
            expect(git.run(source, ['show', `${branch}:${upstream}`])).toMatchObject({ ok: true, stdout: content });
            expect(git.run(source, ['diff', '--summary', `main..${branch}`, '--', upstream]).stdout.trim())
                .toBe(`mode change 100644 => 100755 ${upstream}`);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each(['same source', 'different source'])('blocks publish before staging a legacy flat collision from the %s', async (origin) => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const sourceName = 'local/tools';

        try {
            writeSourceSkill(source, 'skills/tool', 'direct');
            putRestoreFile(source, 'skills/tool/local-only.txt', 'direct content');
            writeSourceSkill(source, 'skills/.curated/tool', 'curated');
            initializeSourceRepository(source);
            mockSources({ [sourceName]: source });
            writeManifest(workspace, ['codex'], [{ source: sourceName, skills: ['direct'] }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });

            const lockFile = path.join(workspace, 'skills.lock.json');
            const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as LockData;
            delete lock.skillLayout;
            const sourceMeta = lock.sources[sourceName];
            const nestedEntry = {
                name: 'curated',
                sourcePath: 'skills/.curated/tool',
                hash: Hashing.hashDirectory(path.join(source, 'skills/.curated/tool')),
                sharedFiles: [],
            };
            fs.cpSync(path.join(source, nestedEntry.sourcePath), path.join(workspace, '.agents/skills/.curated/tool'), { recursive: true });
            if (origin === 'same source') {
                sourceMeta.skillEntries.push(nestedEntry);
            }
            else {
                lock.sources['local/other'] = { ...sourceMeta, skillEntries: [nestedEntry] };
            }
            fs.writeFileSync(lockFile, JSON.stringify(lock));
            const stage = vi.spyOn(PublishWorkspace.prototype, 'stagePublishPlan');

            const result = await manager.runPublish({ source: sourceName, dryRun: true, createPr: false });
            expect(result).toMatchObject({ status: 'error' });
            expect(result).toHaveProperty('details', expect.stringContaining('Managed destination collision'));
            expect(stage).not.toHaveBeenCalled();
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('rejects overlapping upstream skill trees before staging a child edit', async () => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const sourceName = 'local/tools';

        try {
            writeSourceSkill(source, 'skills/group/parent', 'z-parent');
            writeSourceSkill(source, 'skills/group/parent/child', 'a-child');
            putRestoreFile(source, 'skills/group/parent/child/data', 'original');
            initializeSourceRepository(source);
            mockSources({ [sourceName]: source });
            writeManifest(workspace, ['codex'], [{ source: sourceName, skills: ['a-child', 'z-parent'] }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            putRestoreFile(workspace, '.agents/skills/child/data', 'edited');
            const stage = vi.spyOn(PublishWorkspace.prototype, 'stagePublishPlan');

            const result = await manager.runPublish({ source: sourceName, dryRun: true, createPr: false });
            expect(result).toMatchObject({ status: 'error' });
            expect(result).toHaveProperty('details', expect.stringContaining('Cannot publish overlapping skill directories'));
            expect(stage).not.toHaveBeenCalled();
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([
        { dependent: 'installed', file: 'SKILL.md' },
        { dependent: 'missing', file: 'SKILL.md' },
        { dependent: 'installed', file: 'ref.txt' },
        { dependent: 'missing', file: 'ref.txt' },
    ])('blocks removal of a skill containing $file when the dependent is $dependent', async ({ dependent, file }) => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const declaration = `skills/g/demo/${file}`;
        const branch = 'publish-test/remove-required-demo';

        try {
            writeSourceSkill(source, 'skills/g/demo', 'demo');
            if (file !== 'SKILL.md') {
                putRestoreFile(source, declaration, 'shared reference');
            }
            writeSourceSkill(source, 'skills/g/keeper', 'keeper', [`g/demo/${file}`]);
            initializeSourceRepository(source);
            mockSources({ 'local/dependent': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/dependent', skills: true }]);
            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });

            fs.rmSync(path.join(workspace, '.agents/skills/demo'), { recursive: true });
            if (dependent === 'missing') {
                fs.rmSync(path.join(workspace, '.agents/skills/keeper'), { recursive: true });
            }
            const stage = vi.spyOn(PublishWorkspace.prototype, 'stagePublishPlan');
            for (const dryRun of [true, false]) {
                const result = await manager.runPublish({
                    source: 'local/dependent', branch, removeSkills: ['demo'], dryRun, confirmDeletes: true, createPr: false,
                });
                expect(result).toMatchObject({ status: 'error', error: 'Invalid publish selection.' });
                expect(result).toHaveProperty('details', `Cannot remove skill "demo" while the shared file "${declaration}" is declared by "keeper".`);
            }
            expect(stage).not.toHaveBeenCalled();
            expect(new GitRunner().run(source, ['show-ref', '--verify', `refs/heads/${branch}`]).ok).toBe(false);

            writeSourceSkill(workspace, '.agents/skills/keeper', 'keeper');
            expect(await manager.runPublish({ source: 'local/dependent', removeSkills: ['demo'], dryRun: true, createPr: false }))
                .toMatchObject({
                    status: 'completed',
                    result: { changedFiles: [
                        { status: 'D', path: 'skills/g/demo/SKILL.md' },
                        ...(file === 'SKILL.md' ? [] : [{ status: 'D', path: declaration }]),
                        { status: 'M', path: 'skills/g/keeper/SKILL.md' },
                    ] },
                });
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test.each([false, true])('deletes only the missing flat skill when explicitly requested (copied declaration = %s)', async (copiedDeclaration) => {
        const root = createTempDir();
        const source = path.join(root, 'source');
        const workspace = path.join(root, 'workspace');
        const upstream = 'skills/g/demo/SKILL.md';
        const branch = 'publish-test/remove-demo';

        try {
            configurePublishIdentity(root);
            writeSourceSkill(source, 'skills/g/demo', 'demo', copiedDeclaration ? ['g/demo/SKILL.md'] : []);
            initializeSourceRepository(source);
            mockSources({ 'local/demo': source });
            writeManifest(workspace, ['codex'], [{ source: 'local/demo', skills: true }]);

            const manager = createManager({ cwd: workspace });
            expect(await manager.runSync({ update: true })).toMatchObject({ status: 'completed' });
            fs.rmSync(path.join(workspace, '.agents/skills/demo'), { recursive: true });
            expect(fs.existsSync(path.join(workspace, '.agents/skills/g/demo/SKILL.md'))).toBe(copiedDeclaration);

            const options = { source: 'local/demo', createPr: false };
            const missing = await manager.runPublish({ ...options, dryRun: true });
            expect(missing).toMatchObject({ status: 'completed', result: { changedFiles: [] } });
            expect(missing).toHaveProperty('result.warnings', expect.arrayContaining([expect.stringContaining('demo" is managed but missing locally')]));
            const remove = { ...options, removeSkills: ['demo'] };
            const deleted = [{ status: 'D', path: upstream }];
            expect(await manager.runPublish({ ...remove, dryRun: true })).toMatchObject({ status: 'completed', result: { changedFiles: deleted } });
            expect(await manager.runPublish({ ...remove, branch })).toMatchObject({
                status: 'error',
                error: 'Delete operations were planned but --confirm-deletes was not provided.',
            });

            const git = new GitRunner();
            expect(git.run(source, ['show-ref', '--verify', `refs/heads/${branch}`]).ok).toBe(false);
            expect(await manager.runPublish({ ...remove, branch, confirmDeletes: true })).toMatchObject({
                status: 'completed',
                result: { changedFiles: deleted },
            });
            expect(git.run(source, ['diff', '--name-status', `main..${branch}`]).stdout.trim()).toBe(`D\t${upstream}`);
            expect(git.run(source, ['show', `main:${upstream}`]).ok).toBe(true);
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('plans a publish from local changes without mutating the source in dry-run mode', async () => {
        const root = createTempDir();
        const sourceDir = path.join(root, 'source');
        const workspaceDir = path.join(root, 'workspace');
        const sourceName = 'local/source';
        const resolvedSource: ResolvedSource = {
            ok: true,
            handler: 'github',
            provider: 'github',
            url: sourceDir,
            ref: null,
            subpath: null,
            webUrl: sourceDir,
        };

        try {
            createSourceRepository(sourceDir);
            fs.mkdirSync(workspaceDir, { recursive: true });
            fs.writeFileSync(path.join(workspaceDir, 'skills.json'), JSON.stringify({
                schemaVersion: 2,
                agents: ['codex'],
                sources: [{ source: sourceName, skills: true, publish: { createPr: false } }],
            }), 'utf8');
            fs.writeFileSync(path.join(workspaceDir, 'skills.lock.json'), JSON.stringify({
                schemaVersion: 5,
                generatedAt: new Date().toISOString(),
                agents: [],
                sources: {},
            }), 'utf8');
            vi.spyOn(SourceResolver.prototype, 'resolve').mockReturnValue(resolvedSource);

            const manager = createManager({ cwd: workspaceDir });
            const syncResult = await manager.runSync({ update: true });
            expect(syncResult.status).toBe('completed');

            const localSkillPath = path.join(workspaceDir, '.agents', 'skills', 'example', 'SKILL.md');
            fs.appendFileSync(localSkillPath, '\nLocal change\n', 'utf8');

            const publishResult = await manager.runPublish({
                source: sourceName,
                dryRun: true,
                createPr: false,
            });

            expect(publishResult).toMatchObject({
                status: 'completed',
                exitCode: 0,
                result: {
                    dryRun: true,
                    message: 'Dry-run completed.',
                },
            });
            if (publishResult.status !== 'completed') {
                return;
            }

            expect(publishResult.result.changedFiles).toEqual(expect.arrayContaining([
                { status: 'M', path: '.agents/skills/example/SKILL.md' },
            ]));
            expect(fs.readFileSync(path.join(sourceDir, '.agents', 'skills', 'example', 'SKILL.md'), 'utf8')).not.toContain('Local change');
        }
        finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

function configurePublishIdentity(root: string): void {
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
    vi.stubEnv('GIT_AUTHOR_NAME', 'LSM fixture');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'fixture@example.com');
    vi.stubEnv('GIT_COMMITTER_NAME', 'LSM fixture');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'fixture@example.com');
}

function createSourceRepository(sourceDir: string): void {
    const skillDir = path.join(sourceDir, '.agents', 'skills', 'example');
    const sharedDir = path.join(sourceDir, '.agents', 'skills', 'shared');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
        '---',
        'name: Example',
        'description: Example skill',
        'shared_files:',
        '  - shared/config.json',
        '---',
        '',
        '# Example',
        '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sharedDir, 'config.json'), '{"enabled":true}\n', 'utf8');

    initializeSourceRepository(sourceDir);
}

function initializeSourceRepository(sourceDir: string): void {
    const runner = new GitRunner();
    expect(runner.run(null, ['init', '-b', 'main', sourceDir]).ok).toBe(true);
    expect(runner.run(sourceDir, ['config', 'user.email', 'test@example.com']).ok).toBe(true);
    expect(runner.run(sourceDir, ['config', 'user.name', 'Test User']).ok).toBe(true);
    expect(runner.run(sourceDir, ['config', 'commit.gpgsign', 'false']).ok).toBe(true);
    commitSourceRepository(sourceDir, 'initial');
}

function commitSourceRepository(sourceDir: string, message: string): void {
    const runner = new GitRunner();
    expect(runner.run(sourceDir, ['add', '.']).ok).toBe(true);
    expect(runner.run(sourceDir, ['commit', '-m', message]).ok).toBe(true);
}

function writeSourceSkill(root: string, directory: string, name: string, shared: string[] = []): void {
    const lines = ['---', `name: ${name}`, `description: Fixture for ${name}`];
    if (shared.length > 0) {
        lines.push('shared_files:', ...shared.map(file => `  - ${file}`));
    }
    putRestoreFile(root, `${directory}/SKILL.md`, [...lines, '---', '', `# ${name}`, ''].join('\n'));
}

function writeManifest(root: string, agents: string[], sources: { source: string; skills: true | string[] }[]): void {
    putRestoreFile(root, 'skills.json', JSON.stringify({ schemaVersion: 2, agents, sources }));
}

function readLock(root: string): LockData {
    return JSON.parse(fs.readFileSync(path.join(root, 'skills.lock.json'), 'utf8')) as LockData;
}

function mockSources(sources: { [key: string]: string }): void {
    vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation((source): ResolvedSource => ({
        ok: true, handler: 'github', provider: 'github', url: sources[source], ref: null, subpath: null, webUrl: sources[source],
    }));
}

async function expectSyncCollision(root: string, options: { update?: boolean; force?: boolean }, details: string[]): Promise<void> {
    const result = await createManager({ cwd: root }).runSync(options);
    expect(result).toMatchObject({ status: 'error', exitCode: 1 });
    if (result.status !== 'error') {
        throw new Error('Expected a structural sync error.');
    }
    expect(result.error).toContain('Managed destination collision');
    details.forEach((detail) => {
        expect(result.error).toContain(detail);
    });
}
