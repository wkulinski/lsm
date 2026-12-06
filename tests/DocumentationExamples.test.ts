import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createManager } from '../src';
import ManifestNormalizer from '../src/core/manifest/ManifestNormalizer';
import SourceResolver from '../src/core/source/SourceResolver';
import InstallationStateStore from '../src/core/sync/InstallationStateStore';
import { createTempDir } from './helpers';
import { createRestoreFixture, putRestoreFile, restoreHelper, restoreShared } from './fixtures/installationRestore';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readDoc(relativePath: string): string {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function manifestExamples(document: string): unknown[] {
    return [...document.matchAll(/^[ \t]*```json\n([\s\S]*?)\n[ \t]*```/gm)]
        .map(match => match[1])
        .filter(block => block.includes('"schemaVersion"') && block.includes('"sources"'))
        .map(block => JSON.parse(block) as unknown);
}

describe('documentation examples', () => {
    test('manifest examples in the configuration reference are accepted by the manifest parser', () => {
        const normalizer = new ManifestNormalizer({ manifestFileName: 'skills.json' });
        const examples = manifestExamples(readDoc('docs/configuration.md'));

        expect(examples.length).toBeGreaterThanOrEqual(1);
        examples.forEach((example) => {
            expect(() => normalizer.normalize(example)).not.toThrow();
        });
    });

    test('the shipped example manifest is accepted by the manifest parser', () => {
        const manifest = JSON.parse(readDoc('examples/skills.json')) as unknown;

        expect(() => new ManifestNormalizer({ manifestFileName: 'skills.json' }).normalize(manifest)).not.toThrow();
    });

    test('the README quick start uses the shipped example manifest', () => {
        const quickStart = /cat > skills\.json <<'EOF'\n([\s\S]*?)\nEOF/.exec(readDoc('README.md'));
        expect(quickStart?.[1]).toBeTruthy();

        expect(JSON.parse(quickStart?.[1] ?? '{}')).toEqual(JSON.parse(readDoc('examples/skills.json')));
    });
});

/** Execute authored documentation, rather than a second copy of its example implementation. */
async function installationExample(name: string, ...args: unknown[]): Promise<unknown> {
    const guide = readDoc('docs/programmatic-api.md');
    const match = new RegExp(`<!-- example: ${name} -->\\n\x60\x60\x60js\\n([\\s\\S]*?)\\n\x60\x60\x60`).exec(guide);
    if (!match) {
        throw new Error(`Missing runnable documentation example: ${name}`);
    }
    const example: unknown = runInNewContext(`${match[1]}\n${name}`, { createManager, execFileSync }, { timeout: 1000 });
    if (typeof example !== 'function') {
        throw new Error(`Documentation example is not a function: ${name}`);
    }
    return (example as (...values: unknown[]) => Promise<unknown>)(...args);
}

describe('documented installation API examples', () => {
    let directory: string;
    let fixture: ReturnType<typeof createRestoreFixture>;
    beforeEach(() => {
        directory = createTempDir();
        fixture = createRestoreFixture(directory);
        vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(() => fixture.resolved);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const store = (): InstallationStateStore => new InstallationStateStore({ root: fixture.workspace, manifestPath: 'skills.json', lockPath: 'skills.lock.json' });
    const recordHistory = (): string => {
        execFileSync('git', ['init', '-b', 'main'], { cwd: fixture.workspace });
        execFileSync('git', ['add', 'skills.json', 'skills.lock.json'], { cwd: fixture.workspace });
        execFileSync('git', ['-c', 'user.name=Documentation fixture', '-c', 'user.email=docs@example.invalid', 'commit', '-m', 'installation A'], { cwd: fixture.workspace });
        return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.workspace, encoding: 'utf8' }).trim();
    };

    test('checks without writes, bootstraps offline and repairs a deleted file', async () => {
        const resolver = vi.spyOn(SourceResolver.prototype, 'resolve').mockImplementation(() => {
            throw new Error('Offline example must not resolve sources');
        });
        expect(await installationExample('inspectInstallation', fixture.workspace)).toMatchObject({ status: 'compliant', baselineOrigin: 'none' });
        expect(fs.existsSync(path.join(fixture.workspace, 'var'))).toBe(false);
        expect(await installationExample('restoreInstallation', fixture.workspace)).toMatchObject({ status: 'completed', changes: [], baselineWritten: true });
        expect(resolver).not.toHaveBeenCalled();
        resolver.mockReturnValue(fixture.resolved);
        fs.unlinkSync(path.join(fixture.workspace, restoreHelper));
        expect(await installationExample('restoreInstallation', fixture.workspace)).toMatchObject({ status: 'completed' });
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('A helper\n');
    });

    test('preserves non-target files when no baseline or candidate exists', async () => {
        fixture.activate(fixture.b);
        expect(await installationExample('inspectInstallation', fixture.workspace)).toMatchObject({ status: 'conflict', baselineOrigin: 'none' });
        expect(await installationExample('restoreInstallation', fixture.workspace)).toMatchObject({ status: 'conflict', changes: [], baselineWritten: false });
        expect(fs.existsSync(store().directory)).toBe(false);
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('A helper\n');
    });

    test('reads historical contents, validates actual files and rejects candidates once baseline exists', async () => {
        const revision = recordHistory();
        fixture.activate(fixture.b);
        expect(await installationExample('inspectMigration', fixture.workspace, fixture.a)).toMatchObject({ status: 'repairable', baselineOrigin: 'previous-lock' });
        expect(fs.existsSync(store().directory)).toBe(false);
        putRestoreFile(fixture.workspace, restoreHelper, 'local edit');
        expect(await installationExample('migrateInstallation', fixture.workspace, revision)).toMatchObject({ status: 'error', errors: [{ code: 'invalid-previous-lock' }] });
        expect(fs.readFileSync(path.join(fixture.workspace, restoreHelper), 'utf8')).toBe('local edit');
        putRestoreFile(fixture.workspace, restoreHelper, 'A helper\n');
        expect(await installationExample('migrateInstallation', fixture.workspace, revision)).toMatchObject({ status: 'completed', baselineOrigin: 'previous-lock' });
        expect(await installationExample('rejectCandidateWithBaseline', fixture.workspace, fixture.a)).toEqual(['previous-lock-with-baseline']);
        expect(await installationExample('inspectMigration', fixture.workspace, fixture.a)).toMatchObject({ status: 'error', errors: [{ code: 'previous-lock-with-baseline' }] });
    });

    test('uses the same migration example for content-only executable v5 shared files', async () => {
        fixture = createRestoreFixture(path.join(directory, 'legacy'), { version: 5 });
        const revision = recordHistory();
        fixture.activate(fixture.b);
        expect(await installationExample('migrateInstallation', fixture.workspace, revision)).toMatchObject({ status: 'completed' });
        expect(fs.statSync(path.join(fixture.workspace, restoreShared)).mode & 0o111).toBe(0o111);
        expect(store().read()?.inventory.files.find(file => file.path === restoreShared)?.executable).toBe(null);
    });

    test('returns the documented committed-cleanup result and resumes without rolling back baseline', async () => {
        await installationExample('restoreInstallation', fixture.workspace);
        fixture.activate(fixture.b);
        const cleanup = vi.spyOn(InstallationStateStore.prototype, 'clearPending').mockImplementation(() => {
            throw new Error('Cleanup temporarily inaccessible');
        });
        const guide = readDoc('docs/programmatic-api.md');
        const resultBlock = /```json\n(\{\n[\s\S]*?"codes": \["cleanup-failed"\][\s\S]*?\})\n```/.exec(guide);
        expect(resultBlock).not.toBe(null);
        expect(await installationExample('resumeInstallation', fixture.workspace)).toEqual(JSON.parse(resultBlock?.[1] ?? '{}'));
        const baseline = fs.readFileSync(store().filePath);
        cleanup.mockRestore();
        expect(await installationExample('resumeInstallation', fixture.workspace)).toEqual({ status: 'completed', baselineWritten: true, recoveryPending: false, codes: [] });
        expect(fs.readFileSync(store().filePath)).toEqual(baseline);
    });
});
