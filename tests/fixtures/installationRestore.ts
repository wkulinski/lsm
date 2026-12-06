import fs from 'node:fs';
import path from 'node:path';

import GitRunner from '../../src/core/git/GitRunner';
import Hashing from '../../src/core/shared/Hashing';
import InstallationInventory from '../../src/core/sync/InstallationInventory';
import type { LockData, ResolvedSource } from '../../src/core/types';

export const restoreSource = 'local/locked';
export const restoreSkill = '.agents/skills/alpha/SKILL.md';
export const restoreHelper = '.agents/skills/alpha/helper.txt';
export const restoreObsolete = '.agents/skills/alpha/obsolete.txt';
export const restoreShared = '.agents/skills/_shared/common.sh';
export const restoreAgent = '.opencode/agents/advisor.md';
export const restorePlugin = '.opencode/plugins/helper.ts';

export function putRestoreFile(root: string, relative: string, content: string | Buffer, mode = 0o644): void {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    fs.chmodSync(absolute, mode);
}

export function restoreSnapshot(root: string, relative = ''): unknown[] {
    const absolute = path.join(root, relative);
    const stat = fs.lstatSync(absolute);
    return [{ path: relative, mode: stat.mode, content: stat.isFile() ? fs.readFileSync(absolute).toString('hex') : stat.isSymbolicLink() ? fs.readlinkSync(absolute) : null },
        ...(stat.isDirectory() ? fs.readdirSync(absolute).sort().flatMap(name => restoreSnapshot(root, relative ? `${relative}/${name}` : name)) : [])];
}

export function createRestoreFixture(root: string, { version = 6, agents = ['codex', 'claude-code'], shape = 'none' }: {
    version?: number;
    agents?: string[];
    shape?: 'none' | 'file-to-directory' | 'directory-to-file';
} = {}): { workspace: string; source: string; resolved: ResolvedSource; a: LockData; b: LockData; activate(lock: LockData): void } {
    const source = path.join(root, 'source');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(workspace);
    const runner = new GitRunner();
    const git = (args: string[]): string => {
        const result = runner.run(source, args);
        if (!result.ok) {
            throw new Error(result.stderr || result.stdout);
        }
        return result.stdout.trim();
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'LSM fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    git(['config', 'commit.gpgsign', 'false']);
    const contents = new Map<string, { content: Buffer; mode: number }>();
    const make = (label: string): LockData => {
        fs.rmSync(path.join(source, '.agents'), { recursive: true, force: true });
        fs.rmSync(path.join(source, '.opencode'), { recursive: true, force: true });
        putRestoreFile(source, restoreSkill, `---\nname: Alpha\ndescription: Fixture ${label}\n---\n# ${label}\n`);
        putRestoreFile(source, restoreHelper, `${label} helper\n`);
        if (label === 'A') {
            putRestoreFile(source, restoreObsolete, 'obsolete A\n');
        }
        if (shape !== 'none') {
            const directory = shape === 'file-to-directory' ? label === 'B' : label === 'A';
            putRestoreFile(source, `.agents/skills/alpha/shape${directory ? '/nested/value.txt' : ''}`, `${label} shape\n`);
        }
        putRestoreFile(source, restoreShared, `${label} shared\n`, label === 'A' ? 0o755 : 0o644);
        if (version === 6) {
            putRestoreFile(source, '.opencode/agent/advisor.md', `${label} agent\n`);
            putRestoreFile(source, restorePlugin, `${label} plugin\n`);
        }
        git(['add', '.']);
        git(['-c', 'commit.gpgsign=false', 'commit', '-m', label]);
        const commit = git(['rev-parse', 'HEAD']);
        const hash = Hashing.hashDirectory(path.join(source, '.agents/skills/alpha'));
        if (!hash) {
            throw new Error('Missing fixture skill.');
        }
        const sharedHash = Hashing.sha256File(path.join(source, restoreShared));
        const lock: LockData = {
            schemaVersion: version,
            agents,
            subagents: version === 6
                ? ['opencode']
                : [],
            sources: {
                [restoreSource]: {
                    mode: 'explicit', listedAt: null,
                    skillEntries: [{ name: 'Alpha', sourcePath: '.agents/skills/alpha', sharedFiles: [restoreShared], hash }],
                    ...(version === 6
                        ? {
                            subagentMode: 'explicit' as const,
                            subagentEntries: [{ name: 'Advisor', sourcePath: '.opencode/agent/advisor.md', targetPath: restoreAgent, sharedFiles: [restoreShared], hash: { sha256: Hashing.sha256File(path.join(source, '.opencode/agent/advisor.md')), executable: false } }],
                            pluginEntries: [{ sourcePath: restorePlugin, targetPath: restorePlugin, hash: { sha256: Hashing.sha256File(path.join(source, restorePlugin)), executable: false } }],
                            sharedEntries: [{ sourcePath: restoreShared, targetPath: restoreShared, owners: ['skill:Alpha', 'subagent:Advisor'], hash: { sha256: sharedHash, executable: label === 'A' } }],
                        }
                        : { sharedFileHashes: [{ path: restoreShared, sha256: sharedHash }] }),
                    resolved: { requestedRef: null, defaultBranch: 'main', resolvedRef: 'main', resolvedCommit: commit, subpath: null, resolvedAt: null },
                },
            },
        };
        if (label === 'A') {
            InstallationInventory.fromLock(workspace, lock).files.forEach((file) => {
                const original = path.join(source, file.sources[0].sourcePath);
                contents.set(file.path, { content: fs.readFileSync(original), mode: fs.statSync(original).mode & 0o7777 });
            });
        }
        return lock;
    };
    const a = make('A');
    const b = make('B');
    const activate = (lock: LockData): void => {
        fs.writeFileSync(path.join(workspace, 'skills.json'), JSON.stringify({
            schemaVersion: 2, agents: lock.agents, subagents: lock.subagents,
            sources: [{ source: restoreSource, skills: ['Alpha'], ...(version === 6 ? { subagents: ['Advisor'] } : {}) }],
        }));
        fs.writeFileSync(path.join(workspace, 'skills.lock.json'), JSON.stringify(lock));
    };
    contents.forEach((value, relative) => {
        putRestoreFile(workspace, relative, value.content, value.mode);
    });
    activate(a);
    return { source, workspace, a, b, activate, resolved: { ok: true, handler: 'github', provider: 'github', url: source, ref: null, subpath: null, webUrl: source } };
}
