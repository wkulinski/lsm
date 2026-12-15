#!/usr/bin/env node
// Installs the packed @wkulinski/lsm archive into an empty project and checks the
// delivered CLI, the library entry point and the bundled example end to end.
//
//   node scripts/smoke-package.mjs [archive.tgz]
//
// Without an argument the archive is packed from the current checkout (run `npm run build` first).
// With an argument that exact archive is checked and nothing is rebuilt.
// Only Node built-ins are used so the script runs on the oldest supported Node.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exampleDir = path.join(repositoryRoot, 'examples');
const exampleSourceUrl = 'https://github.com/wkulinski/lsm/tree/master/examples/skill-source';
const exampleRepositoryUrl = 'https://github.com/wkulinski/lsm.git';

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { encoding: 'utf8', ...options });
    if (result.error) {
        throw result.error;
    }
    return result;
}

function runChecked(command, args, options = {}) {
    const result = run(command, args, options);
    assert.equal(result.status, 0, `${command} ${args.join(' ')} exited with ${String(result.status)}\n${result.stdout}${result.stderr}`);
    return result;
}

// Node refuses to spawn npm.cmd without a shell on Windows, so npm's own entry point runs there instead.
function npm(args, options = {}) {
    if (process.platform !== 'win32') {
        return runChecked('npm', args, options);
    }
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return runChecked(process.execPath, [npmCli, ...args], options);
}

function git(cwd, args) {
    return runChecked('git', args, { cwd }).stdout.trim();
}

function step(message) {
    process.stdout.write(`- ${message}\n`);
}

function packArchive(destination) {
    const result = npm(['pack', '--json', '--pack-destination', destination], { cwd: repositoryRoot });
    const [entry] = JSON.parse(result.stdout);
    return path.join(destination, entry.filename);
}

// Local Git fixture holding the same files the documentation points users to.
function createSourceRepository(sourceDir) {
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.cpSync(path.join(exampleDir, 'skill-source'), path.join(sourceDir, 'examples', 'skill-source'), { recursive: true });
    // Exercise a lock produced by sync where SKILL.md is also a shared file.
    const skillDefinition = path.join(sourceDir, 'examples/skill-source/skills/hello-lsm/SKILL.md');
    fs.writeFileSync(skillDefinition, fs.readFileSync(skillDefinition, 'utf8')
        .replace(/^shared_files:(\r?\n)/m, '$&  - hello-lsm/SKILL.md$1'));
    fs.writeFileSync(path.join(sourceDir, 'examples/skill-source/skills/hello-lsm/obsolete.txt'), 'Only installation A owns this file.\n');
    git(sourceDir, ['init']);
    git(sourceDir, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
    git(sourceDir, ['add', '.']);
    git(sourceDir, ['-c', 'user.name=LSM Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-m', 'example fixture']);
}

// Process-local Git URL rewriting sends the example URL to the fixture. It never touches user Git config.
function createEnvironment(sourceDir) {
    return {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${sourceDir}.insteadOf`,
        GIT_CONFIG_VALUE_0: exampleRepositoryUrl,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
    };
}

function checkInstalledPackage(projectDir, archiveVersion) {
    const packageDir = path.join(projectDir, 'node_modules', '@wkulinski', 'lsm');
    const installed = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    assert.ok(installed.bin?.lsm, 'package.json does not declare the lsm binary');
    const wrapper = path.join(packageDir, installed.bin.lsm);
    assert.ok(fs.existsSync(wrapper), `${installed.bin.lsm} is missing from the installed package`);
    const linked = path.join(projectDir, 'node_modules', '.bin', 'lsm');
    assert.ok(fs.existsSync(linked), 'npm did not link the lsm binary into node_modules/.bin');
    assert.ok(fs.existsSync(path.join(packageDir, 'dist', 'index.mjs')), 'dist/index.mjs is missing from the installed package');
    assert.ok(fs.existsSync(path.join(packageDir, 'dist', 'index.d.mts')), 'dist/index.d.mts is missing from the installed package');
    assert.ok(fs.existsSync(path.join(packageDir, 'LICENSE')), 'LICENSE is missing from the installed package');

    const version = runChecked(process.execPath, [linked, '--version'], { cwd: projectDir }).stdout.trim();
    assert.ok(version.includes(archiveVersion), `lsm --version printed "${version}", expected ${archiveVersion}`);
    step(`CLI reports version ${archiveVersion}`);

    const help = runChecked(process.execPath, [wrapper, '--help'], { cwd: projectDir }).stdout;
    assert.match(help, /sync/, 'lsm --help does not mention the sync command');
    step('CLI help lists the sync command');

    runChecked(process.execPath, [
        '--input-type=module',
        '-e',
        "import { createManager } from '@wkulinski/lsm'; if (typeof createManager !== 'function') { throw new Error('createManager is not a function'); }",
    ], { cwd: projectDir });
    step('createManager() is importable from the package entry point');
    checkDeclarations(projectDir, packageDir);

    return wrapper;
}

function checkDeclarations(projectDir, packageDir) {
    const declarations = fs.readFileSync(path.join(packageDir, 'dist/index.d.mts'), 'utf8');
    const exports = ['InstallationCheckResult', 'InstallationRestoreResult', 'InstallationOptions', 'InstallationChange', 'InstallationDiagnostic', 'InstallationPathResult', 'InstallationPathState'];
    for (const name of exports) {
        assert.match(declarations, new RegExp(`export \\{[^}]*\\b${name}\\b[^}]*\\}`, 's'), `Missing declaration export: ${name}`);
    }
    const compiler = path.join(repositoryRoot, 'node_modules/typescript/bin/tsc');
    if (!fs.existsSync(compiler)) {
        step('public type exports are present; consumer compilation runs when checkout dev dependencies are installed');
        return;
    }
    const contract = path.join(projectDir, 'contract.mts');
    fs.writeFileSync(contract, `
import { createManager, type InstallationCheckResult, type InstallationRestoreResult,
    type InstallationOptions, type InstallationChange, type InstallationDiagnostic,
    type InstallationPathResult, type InstallationPathState } from '@wkulinski/lsm';
const options: InstallationOptions = {};
const check: InstallationCheckResult = await createManager().runCheckInstallation(options);
const restored: InstallationRestoreResult = await createManager().runRestoreInstallation(options);
const change: InstallationChange = { path: 'example', action: 'write' };
const diagnostic: InstallationDiagnostic = { code: 'concurrent-change', message: 'Retry inspection.' };
const state: InstallationPathState = 'missing';
const file: InstallationPathResult = { path: 'example', state, reason: 'Missing file.', owners: [] };
if (restored.status === 'completed') { const success: 0 = restored.exitCode; void success; }
if (check.status === 'compliant') { const success: 0 = check.exitCode; void success; }
void [change, diagnostic, file];
// @ts-expect-error Safe restoration has no conflict-approval option.
await createManager().runRestoreInstallation({ force: true });
`);
    runChecked(process.execPath, [compiler, '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2022', '--types', 'node', '--typeRoots', path.join(repositoryRoot, 'node_modules/@types'), contract], { cwd: projectDir });
    step('installed archive types compile in a consumer, including discriminated results');
}

function checkTemplates(wrapper, workDir, env) {
    const emptyDir = path.join(workDir, 'empty');
    fs.mkdirSync(emptyDir);
    const result = run(process.execPath, [wrapper, 'sync'], { cwd: emptyDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.notEqual(result.status, 0, 'sync in an empty directory should ask the user to fill in the templates');
    assert.ok(fs.existsSync(path.join(emptyDir, 'skills.json')), 'skills.json template was not created');
    assert.ok(fs.existsSync(path.join(emptyDir, 'skills.lock.json')), 'skills.lock.json template was not created');
    step('first run creates skills.json and skills.lock.json templates');
}

function checkExampleInstall(wrapper, workDir, env) {
    const workspace = path.join(workDir, 'workspace');
    fs.mkdirSync(workspace);
    fs.copyFileSync(path.join(exampleDir, 'skills.json'), path.join(workspace, 'skills.json'));
    const manifest = JSON.parse(fs.readFileSync(path.join(workspace, 'skills.json'), 'utf8'));
    assert.equal(manifest.sources[0].source, exampleSourceUrl, 'examples/skills.json does not point to the documented source');

    runChecked(process.execPath, [wrapper, 'sync', '--update'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const skill = path.join(workspace, '.agents', 'skills', 'hello-lsm', 'SKILL.md');
    const shared = path.join(workspace, '.agents', 'skills', '_shared', 'hello-lsm.txt');
    const lockPath = path.join(workspace, 'skills.lock.json');
    assert.ok(fs.existsSync(skill), 'hello-lsm skill was not installed');
    assert.ok(fs.existsSync(shared), 'shared file was not installed');
    assert.ok(fs.existsSync(lockPath), 'skills.lock.json was not written');
    assert.equal(
        fs.readFileSync(skill, 'utf8'),
        fs.readFileSync(path.join(workDir, 'source/examples/skill-source/skills/hello-lsm/SKILL.md'), 'utf8'),
    );
    step('sync --update installs the example skill and its shared file');

    const lockBefore = fs.readFileSync(lockPath, 'utf8');
    const listed = runChecked(process.execPath, [wrapper, 'list', '--json'], { cwd: workspace, env }).stdout;
    assert.deepEqual(JSON.parse(listed), ['hello-lsm']);
    const definitions = runChecked(process.execPath, [wrapper, 'list', '--json', '--paths'], { cwd: workspace, env }).stdout;
    assert.deepEqual(JSON.parse(definitions), [{ name: 'hello-lsm', paths: ['.agents/skills/hello-lsm/SKILL.md'] }]);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBefore, 'list changed skills.lock.json');
    step('list --json reports the managed skill from the generated lock');

    const source = JSON.parse(lockBefore).sources[exampleSourceUrl];
    const lockedSkill = source.skillEntries.find(entry => entry.name === 'hello-lsm');
    assert.ok(lockedSkill?.hash.files.some(file => file.path === 'SKILL.md'), 'SKILL.md is missing from the locked skill tree');
    const definitionPath = `${lockedSkill.sourcePath}/SKILL.md`;
    assert.ok(source.sharedEntries.some(entry => entry.sourcePath === definitionPath && entry.owners.includes('skill:hello-lsm')),
        'SKILL.md is missing from the shared files owned by hello-lsm');
    runChecked(process.execPath, [wrapper, 'sync'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(fs.readFileSync(lockPath, 'utf8'), lockBefore, 'locked sync changed skills.lock.json');
    step('locked sync leaves skills.lock.json unchanged');
    return workspace;
}

function checkInstallationApi(projectDir, wrapper, workDir, workspace, sourceDir, env) {
    const script = path.join(projectDir, 'installation-contract.mjs');
    fs.writeFileSync(script, `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createManager } from '@wkulinski/lsm';
const [cwd, phase] = process.argv.slice(2);
const manager = createManager({ cwd });
const skill = path.join(cwd, '.agents/skills/hello-lsm/SKILL.md');
const shared = path.join(cwd, '.agents/skills/_shared/hello-lsm.txt');
const lock = path.join(cwd, 'skills.lock.json');
const manifest = path.join(cwd, 'skills.json');
const before = [fs.readFileSync(manifest, 'utf8'), fs.readFileSync(lock, 'utf8')];
if (phase === 'bootstrap') {
    assert.equal(fs.existsSync(path.join(cwd, 'var')), false);
    assert.equal((await manager.runCheckInstallation()).status, 'compliant');
    assert.equal(fs.existsSync(path.join(cwd, 'var')), false, 'inspection wrote state');
    const bootstrapped = await manager.runRestoreInstallation();
    assert.equal(bootstrapped.status, 'completed');
    assert.equal(bootstrapped.baselineWritten, true);
    assert.deepEqual(bootstrapped.changes, []);
} else {
    assert.equal((await manager.runCheckInstallation()).status, 'repairable');
    const restored = await manager.runRestoreInstallation();
    assert.equal(restored.status, 'completed', JSON.stringify(restored));
    assert.equal(restored.baselineOrigin, 'stored');
    assert.equal(restored.recoveryPending, false);
    assert.equal(fs.existsSync(path.join(cwd, '.agents/skills/hello-lsm/obsolete.txt')), false);
    const content = fs.readFileSync(skill, 'utf8');
    assert.match(content, /Installation B/);
    const sharedContent = fs.readFileSync(shared, 'utf8');
    fs.unlinkSync(skill);
    fs.unlinkSync(shared);
    assert.equal((await manager.runRestoreInstallation()).status, 'completed');
    assert.equal(fs.readFileSync(skill, 'utf8'), content);
    assert.equal(fs.readFileSync(shared, 'utf8'), sharedContent);
    fs.writeFileSync(skill, 'Protected local edit');
    fs.unlinkSync(shared);
    const blocked = await manager.runRestoreInstallation();
    assert.equal(blocked.status, 'conflict');
    assert.deepEqual(blocked.changes, []);
    assert.equal(fs.readFileSync(skill, 'utf8'), 'Protected local edit');
    assert.equal(fs.existsSync(shared), false, 'mixed conflict performed a managed write');
    assert.equal(fs.readFileSync(path.join(cwd, '.agents/skills/hello-lsm/local.txt'), 'utf8'), 'Unmanaged extra');
}
assert.deepEqual([fs.readFileSync(manifest, 'utf8'), fs.readFileSync(lock, 'utf8')], before);
`);
    // Removing Git from PATH proves that aligned check/bootstrap need no source calls.
    runChecked(process.execPath, [script, workspace, 'bootstrap'], { cwd: projectDir, env: { ...env, PATH: path.join(workDir, 'no-git') } });
    step('packed API inspects offline without writes and explicitly establishes baseline');
    const sourceSkill = path.join(sourceDir, 'examples/skill-source/skills/hello-lsm/SKILL.md');
    fs.appendFileSync(sourceSkill, '\nInstallation B\n');
    fs.writeFileSync(path.join(sourceDir, 'examples/skill-source/skills/_shared/hello-lsm.txt'), 'Shared installation B\n');
    fs.unlinkSync(path.join(sourceDir, 'examples/skill-source/skills/hello-lsm/obsolete.txt'));
    git(sourceDir, ['add', '.']);
    git(sourceDir, ['-c', 'user.name=LSM Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-m', 'installation B']);
    const reference = path.join(workDir, 'reference-b');
    fs.mkdirSync(reference);
    fs.copyFileSync(path.join(workspace, 'skills.json'), path.join(reference, 'skills.json'));
    runChecked(process.execPath, [wrapper, 'sync', '--update'], { cwd: reference, env, stdio: ['ignore', 'pipe', 'pipe'] });
    fs.copyFileSync(path.join(reference, 'skills.lock.json'), path.join(workspace, 'skills.lock.json'));
    fs.writeFileSync(path.join(workspace, '.agents/skills/hello-lsm/local.txt'), 'Unmanaged extra');
    runChecked(process.execPath, [script, workspace, 'restore'], { cwd: projectDir, env });
    step('packed API restores proven A to B, repairs deletions and preserves edits/extras without lock updates');
}

function main() {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-package-smoke-'));
    try {
        const archive = process.argv[2]
            ? path.resolve(process.argv[2])
            : packArchive(workDir);
        assert.ok(fs.existsSync(archive), `Archive does not exist: ${archive}`);
        step(`checking ${path.basename(archive)} on Node ${process.versions.node}`);

        const sourceDir = path.join(workDir, 'source');
        createSourceRepository(sourceDir);
        const env = createEnvironment(sourceDir);

        const projectDir = path.join(workDir, 'project');
        fs.mkdirSync(projectDir);
        fs.writeFileSync(path.join(projectDir, 'package.json'), '{"name":"lsm-package-smoke","private":true}\n');
        npm([
            'install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', archive,
        ], { cwd: projectDir });

        const installed = JSON.parse(fs.readFileSync(path.join(projectDir, 'node_modules', '@wkulinski', 'lsm', 'package.json'), 'utf8'));
        const wrapper = checkInstalledPackage(projectDir, installed.version);
        checkTemplates(wrapper, workDir, env);
        const workspace = checkExampleInstall(wrapper, workDir, env);
        checkInstallationApi(projectDir, wrapper, workDir, workspace, sourceDir, env);
        step('package check passed');
    }
    finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

try {
    main();
}
catch (error) {
    process.stderr.write(`Package check failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
}
