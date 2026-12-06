# Programmatic installation API

Import the manager from the package entrypoint. The functions below are complete
JavaScript examples; supply the consumer project directory as `cwd`.

```js
import { execFileSync } from 'node:child_process';
import { createManager } from '@wkulinski/lsm';
```

`createManager({ cwd, manifestPath?, lockPath? })` also exposes the existing
`runSync()` and `runPublish()` workflows. Safe installation operations are
additive library APIs; they do not add a CLI command or alter CLI confirmation
and `--force` behavior. They accept only `{ previousLock? }`, with no force,
update or approval callback.

## Authority and local evidence

The existing local lock is the sole authority for desired content. LSM-owned
metadata at `var/lsm/installation-state/<configuration-identity>.json` records
the last installation LSM verified. Its identity comes from the resolved
manifest/lock locations. It contains versioned lock provenance, file hashes,
recorded executable expectations and an operation UUID. It is local evidence,
not a consumer-maintained list of accepted conflicts. Keep it out of Git and
retain it between controlled starts. Removing it loses historical proof.

The operations cover all configured skill destinations, shared files, OpenCode
subagents and plugins. No operation rewrites the manifest or target lock.

## Inspect without writes

<!-- example: inspectInstallation -->
```js
async function inspectInstallation(cwd) {
    return createManager({ cwd }).runCheckInstallation();
}
```

Inspection does not create configuration, cache or installation state, resolve
source repositories, run Git or fetch missing selection metadata. Missing or
invalid configuration is a structured `error`. An aligned installation returns
`compliant`, even without a baseline. Missing managed files return `repairable`.
Existing non-target files without history are `unproven` and return `conflict`;
they require evidence or explicit reconciliation, not automatic approval.

## Bootstrap and routine restoration

<!-- example: restoreInstallation -->
```js
async function restoreInstallation(cwd) {
    return createManager({ cwd }).runRestoreInstallation();
}
```

For an aligned installation, this explicitly establishes baseline without
source access. With valid baseline A and target lock B, it restores missing or
unchanged older files from exact locked commits. Both individual deletions and
missing trees are repairable, including intentional local deletion. Extra
unmanaged files survive. Only individually owned, unchanged obsolete files are
removed. A changed existing file blocks the entire operation before managed
writes, including otherwise repairable missing files.

Verified file-to-directory transitions remove the unchanged old file first.
Directory-to-file transitions remove proven descendants and verified empty
directories. An unmanaged or modified descendant blocks every managed write;
no safe operation replaces a whole directory recursively.

## First use after upgrading an older LSM

An old installation may have no baseline. A historical Git commit is a place to
obtain candidate lock contents; it is not proof that those contents were
installed. Choose a consumer revision that recorded the prior installation and
pass the parsed lock object, rather than a path, revision string or approval.

<!-- example: migrateInstallation -->
```js
async function migrateInstallation(cwd, revision) {
    const text = execFileSync('git', ['show', `${revision}:skills.lock.json`], {
        cwd,
        encoding: 'utf8',
    });
    const previousLock = JSON.parse(text);
    return createManager({ cwd }).runRestoreInstallation({ previousLock });
}
```

This example reads the default lock path from consumer Git history. With a
custom `lockPath`, use its actual repository-relative path in `git show`.
Git/JSON failures here are caller errors before LSM is invoked. Do not select a
different historical lock merely to make local edits appear unchanged.

LSM validates every candidate path, hash, ownership relationship and actual
existing file. Mixtures of A, target B and missing files are allowed. A file
that matches neither candidate nor target rejects migration. The candidate is
never persisted as a successfully installed baseline; only the fully verified
target is promoted.

<!-- example: inspectMigration -->
```js
async function inspectMigration(cwd, previousLock) {
    return createManager({ cwd }).runCheckInstallation({ previousLock });
}
```

This validates a candidate without writing it. A modified candidate installation
returns `invalid-previous-lock`. Malformed or unsafe candidate metadata can
instead return the underlying `invalid-lock`, `unsafe-path` or
`ownership-conflict` diagnostic. With corrupt stored state, passing a candidate
does not bypass the state error. Once baseline exists, both public operations
reject any supplied candidate with `previous-lock-with-baseline`. Omit it on
subsequent calls:

<!-- example: rejectCandidateWithBaseline -->
```js
async function rejectCandidateWithBaseline(cwd, previousLock) {
    const result = await createManager({ cwd }).runRestoreInstallation({ previousLock });
    return result.errors.map(error => error.code);
}
```

For a valid stored baseline this returns `["previous-lock-with-baseline"]`.
If no suitable historical candidate exists, back up edits and reconcile the
installation to the target, then bootstrap explicitly. LSM does not guess which
existing non-target content is safe to overwrite.

### Legacy executable expectations

Skill member hashes and v5 shared-file hashes prove content only. Their missing
executable expectations remain unknown; inspection does not invent `false` or
infer historical modes from current files. Existing executable v5 shared files
remain eligible for migration based on content, and replacement preserves an
existing file's mode when no target expectation was recorded. V6 shared files,
subagents and plugins have recorded executable expectations and compare them.
The same migration functions above accept validated v5 skill-only locks; no
separate legacy-mode option is needed.

Lock source commits must be full 40- or 64-character lowercase hexadecimal Git
object identifiers, never branch names or abbreviated commits. V5/v6 skill tree
digests retain the legacy producer's locale order so previous clients can read
new locks. Digests are validated in their recorded producer order; inventory
comparison and installation identities use locale-independent ordering. Existing
baseline inventories remain valid regardless of their recorded array order.
Inspection, restoration and locked sync do not change lock bytes.

## Results and next actions

Both operations return sorted `paths`, structured `errors`, and, when available,
`targetIdentity`, `baselineOrigin` (`stored`, `previous-lock`, `none`) and
`recoveryPending`. Restoration additionally returns `changes` (path plus `write`
or `remove`) and `baselineWritten`. Metadata can be absent on early input errors.

`recoveryPending` is `true` when an intent exists and `false` when its absence
has been confirmed. It is `null` when the intent path cannot be inspected safely,
including early path errors. Invalid configuration contents do not hide an
existing intent. A preflight failure before mutation returns `error` with empty
`changes`; it does not imply a partially applied transaction.

`unmanagedExtras`, when present, lists sorted unowned leaf paths inside managed
skill trees. Ordinary extra files do not prevent `compliant` or `completed` and
are never removed. Collecting this list uses paths and object types without
reading file contents. Extras that block a directory-to-file transition also
appear in `paths` as conflicts. Rejected migration candidates retain all
inspected paths alongside the `invalid-previous-lock` diagnostic.

| Status | Operation | Meaning and next action |
|---|---|---|
| `compliant` | Check | Target files and agreed obsolete removals are satisfied. Bootstrap explicitly if baseline is needed. |
| `repairable` | Check | Missing, outdated or unchanged obsolete files can be repaired. Call restoration. |
| `conflict` | Both | Modified, unproven or blocked paths need evidence or manual reconciliation. Preserve edits. |
| `error` | Both | Read the diagnostic, resolve input/source/filesystem problems, then retry. A successful rollback leaves no applied file changes. |
| `completed` | Restore | Final target verification and atomic baseline promotion succeeded. Check `recoveryPending` for outstanding cleanup. |
| `partial` | Restore | Some applied changes could not be rolled back safely. Preserve recovery material, resolve conflicts and retry. |

`exitCode` is `0` for `compliant` and `completed`, otherwise `1`. The exported
restoration type also reserves `repairable`; handle every non-`completed`
result explicitly rather than treating absence of an exception as success.

| Path state | Meaning |
|---|---|
| `current` | Matches target content and any recorded executable expectation. |
| `missing` | Required file is absent. |
| `outdated` | Matches historical evidence or requires a proven shape transition. |
| `obsolete` | Unchanged historical file is absent from target and can be removed. |
| `modified` | Differs from both historical evidence and target. |
| `unproven` | Existing non-target content has no historical proof. |
| `conflict` | Unsafe object, blocked path or incomplete directory ownership. |

`reason` is explanatory text, not an enumerated code. Use path `state` and the
following exact diagnostic `code` values for control flow:

| Diagnostic code | Next action |
|---|---|
| `invalid-input` | Restore missing/valid JSON configuration and check configured paths. |
| `invalid-lock` | Obtain complete valid lock metadata; do not bypass raw hash validation. |
| `selection-mismatch` | Align manifest selections and lock deliberately. |
| `selection-unverifiable` | Supply recorded selection provenance through an explicit reviewed update; inspection never fetches it. |
| `unsafe-path` | Reconcile traversal, symlink or non-regular objects without following them. |
| `ownership-conflict` | Resolve overlapping or unverifiable producer ownership. |
| `filesystem-error` | Fix the filesystem problem reported during inspection. |
| `invalid-installation-state` | Preserve corrupt/foreign metadata and recover it explicitly; a candidate cannot override it. |
| `unsupported-installation-state` | Use a compatible LSM/state version; do not rewrite the schema field. |
| `previous-lock-with-baseline` | Omit the candidate and use stored evidence. |
| `invalid-previous-lock` | Back up edits and supply genuine matching historical evidence or reconcile to target. |
| `installation-not-verified` | Resolve final verification failure before retrying. No new baseline is committed. |
| `source-error` | Restore access to the exact locked commit, then retry. Existing recovery intent is retained. |
| `concurrent-change` | Serialize starts, preserve intervening edits and inspect again. |
| `restore-failed` | Resolve the underlying write/filesystem failure; check `changes` and recovery state. |
| `recovery-required` | Restore the pending operation's configuration or explicitly reconcile changed recovery material. |
| `cleanup-failed` | Installation is committed; retry guarded cleanup without rolling back baseline. |

## Interruption and cleanup

Before managed writes, LSM atomically publishes a complete
`<configuration-identity>.pending.json` intent alongside the baseline. Its
operation identity and historical evidence allow a later call to recheck a real
mixed A/B installation, including an interrupted first-use migration without
resupplying `previousLock`. Source access may still be necessary. Failure to
fetch during recovery retains that evidence.

After all guarded writes, LSM verifies target files, agreed removals and stable
configuration. Atomic baseline replacement is the commit point. Failure before
it retains the old baseline. Rollback acts only on files still matching the
operation's result, including expected absence after a deletion, and never
overwrites intervening edits. After commit, matching pending cleanup is retried
without rolling back the verified baseline. Cleanup alone needs no source access.
If only managed files are missing, retry first finishes matching cleanup, then
starts a new guarded repair, which may need source access. New target edits
discovered before cleanup remain protected; reconcile them explicitly.

<!-- example: resumeInstallation -->
```js
async function resumeInstallation(cwd) {
    const result = await createManager({ cwd }).runRestoreInstallation();
    return {
        status: result.status,
        baselineWritten: result.baselineWritten,
        recoveryPending: result.recoveryPending,
        codes: result.errors.map(error => error.code),
    };
}
```

For committed cleanup failure, this can return:

```json
{
    "status": "completed",
    "baselineWritten": true,
    "recoveryPending": true,
    "codes": ["cleanup-failed"]
}
```

Retry the same function after fixing the cleanup cause. Successful cleanup
returns `completed`, `baselineWritten: true`, `recoveryPending: false`, `codes: []`.
The baseline can also remain committed when a retry reports a new conflict;
`baselineWritten` alone does not mean the current files are compliant. Keep
changed recovery material for explicit reconciliation rather than deleting it
or repeatedly supplying a different candidate.

Consumers must serialize calls for one active installation workflow. Immediate
guards reduce the interval between observation and mutation; they do not provide
filesystem-wide locking or compare-and-swap against arbitrary external writers.
Process-interruption tests do not establish power-loss durability on every
filesystem. Independent overlapping installations are outside this contract.

Managed paths and `var/lsm/installation-state` must be on the same filesystem.
Restoration detects unsupported cross-device staging before any managed write
or removal. Put recovery state on the installation filesystem before retrying.
New files respect the process creation mask; unknown existing modes are preserved
exactly, and rollback restores directory permissions as well as file contents.

## TypeScript and delivery boundary

The package exports `InstallationOptions`, `InstallationCheckResult`,
`InstallationRestoreResult`, `InstallationChange`, `InstallationDiagnostic`,
`InstallationPathResult` and `InstallationPathState`. Import them as types from
`@wkulinski/lsm`. Narrow on `status` before handling a successful result.

A local archive check verifies that archive's runtime and declarations; it is
not proof that an npm release or the repository CI matrix passed. Publication,
verification of an actual published version and consumer adoption are separate
steps. See [Maintaining](maintaining.md) for the release procedure.
