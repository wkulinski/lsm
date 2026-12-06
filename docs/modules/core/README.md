# Core Module

## Scope

The core module contains the package runtime and domain services behind the
CLI and public manager API:

- manager and runtime construction,
- manifest and lock persistence,
- source resolution, Git checkout, and skill discovery,
- locked and update synchronization workflows,
- skill installation, shared-file handling, and conflict detection,
- publish planning and Git workspace operations,
- filesystem, hashing, and path-safety helpers.
- OpenCode subagent discovery, synchronization, sidecar metadata, and managed
  shared files.
- OpenCode plugin discovery and synchronization through the same managed-file
  pipeline.

## Entrypoints

- `src/core/manager/SkillsManager.ts`: public sync, publish, installation inspection and restoration orchestration.
- `src/core/manager/RuntimeFactory.ts`: manifest, lock, and adapter assembly.
- `src/core/sync/SyncService.ts`: locked and `--update` synchronization flow.
- `src/core/source/GitSourceClient.ts`: exact commit checkout for sources.
- `src/core/manifest/ManifestStore.ts`: manifest and lock persistence.

## Invariants

- Locked sync uses the commit and content hashes recorded in the lock.
- `sync --update` is the explicit operation that resolves upstream again and
  writes a new lock after a successful workflow.
- Filesystem writes and removals remain inside the project root and do not
  follow symlinks outside managed paths.
- Local conflicts are reported before managed content is overwritten unless the
  user explicitly confirms or forces the operation.
- A skill directory is replaced through a temporary `.lsm-swap-*` directory, so
  a failed install keeps the previous complete version and the lock is not
  updated. Scanners ignore these directories.
- Publish plans deletions of locally removed managed skill files only when they
  are present in the lock baseline, and requires explicit delete confirmation.
- Subagents are synchronized through the same source workspace, preflight,
  managed-file ownership, and rollback flow as skill shared files.
- Plugins are synchronized through the same managed-file ownership, lock,
  preflight, pruning, and rollback flow as OpenCode subagents.

## Subagent contract

The manifest keeps skill and subagent configuration separate:

- top-level `agents` selects skill integrations;
- top-level `subagents: ["opencode"]` enables OpenCode subagent sync;
- source-level `skills` and `subagents` use the same selection contract: missing,
  `false`, and `[]` mean none; `true` means all; a non-empty array means
  explicit selection.

Manifest files use `schemaVersion: 2`. Existing manifests are migrated
manually; omitted selections that previously meant all must be written as
`true`.

Only Markdown files under `.opencode/agent/` and `.opencode/agents/` are
discovered as subagents. The effective name comes from optional frontmatter or the path
relative to the variant directory. Duplicate names and target paths are
rejected. A matching `<agent>.md.lsm.yaml` sidecar may declare `shared_files`;
its schema is version 1 and every path must remain below
`.agents/skills/_shared/`. Sidecars are metadata and are not installed.

During `sync --update`, the resolver maps a source variant to the matching
project variant, or to `.opencode/agents/` when neither project directory
exists. If both variants exist, each source variant maps to its counterpart.
The resolved `targetPath` is stored in lock v6. Locked `sync` uses that exact
path and does not autodetect again. Lock v5 remains valid for skill-only
manifests; subagent manifests require `sync --update` and are written as v6.

Successful `sync --update` also persists optional per-source `subagentMode`
(`all` or `explicit`) from discovery. None is an explicit empty selection.
Normalization and v6 serialization preserve this metadata when present, but do
not invent it when reading or reserializing older v5/v6 locks. Locked `sync`
does not write or enrich the lock.

`publish` is intentionally sync-only for subagents. Skill-only manifests keep
the existing publish behavior, mixed manifests publish only skills, and a
subagent-only manifest fails before source discovery with:

```text
Publish currently supports skills only; subagents are sync-only.
```

## Plugin contract

Top-level `subagents: ["opencode"]` enables plugin synchronization together
with OpenCode subagents. Plugin selection is not separate and source-level
`subagents` does not filter it. Each regular file below the resolved source
`.opencode/plugins/` directory is discovered recursively, including files with
non-Markdown extensions, and is mapped to the same relative target path below
the project `.opencode/plugins/` directory. A missing directory is empty;
symlinks and paths escaping the source workspace fail safely.

`sync --update` records plugin `sourcePath`, `targetPath`, content hash and
executable bit in optional lock v6 `pluginEntries`. Locked sync uses the
recorded commit and hashes. Upstream drift requires `--update`; stale managed
plugin files are pruned only from the prior plugin ownership set, while
unmanaged files are preserved. Plugin synchronization is sync-only: publish,
plugin execution, and dependency installation are outside the core contract.

The public sync result and OpenCode sync event may expose an optional `plugins`
summary with detected, installed and removed counts. Existing agent, skill and
publish fields remain unchanged, and the CLI omits this additional summary when
no plugin files are present.

## Read-only installation inspection

`createManager({ cwd, manifestPath?, lockPath? }).runCheckInstallation()` reads
existing configuration and returns `InstallationCheckResult`. Its status is
`compliant`, `repairable`, `conflict`, or `error`, with per-path diagnostics and structured
errors. Missing configuration is an error, not a request to create templates.
Inspection does not write project/cache/source files, resolve sources, or run Git.

The strict read boundary validates raw inventories and SHA-256 tree digests
before legacy normalization can omit malformed entries. Destinations include
every configured skill integration, declared shared files, OpenCode subagents
and plugins. Modes are checked only when recorded; skill members and v5 shared
files have unknown executable expectations. Parent symlinks, non-regular objects,
unsafe producer-specific paths and incompatible ownership are never compliant.

Explicit skill selections support locked declared names and directory aliases.
Skill `all`/explicit/none selections are compared offline with the recorded mode
and entries. A recorded v6 `subagentMode` must match the manifest selection mode:
`subagents: true` is verifiable when the lock records `all`. Explicit subagent
selections must match the locked names exactly. Older v6 locks without the
optional field remain readable, but all-subagents selection still returns
`selection-unverifiable`. Only explicit `sync --update` may supply this missing
provenance from discovery; inspection does not fetch sources or infer history.

Both `runCheckInstallation({ previousLock? })` and
`runRestoreInstallation({ previousLock? })` use validated stored installation
evidence. The optional previous lock is a first-use migration input, accepted
only when no stored baseline exists. Inspection validates that evidence without
writing it. Without history, existing non-target content is `unproven`, not
automatically a local edit or safe replacement. The classifier additionally
supports `outdated`, `obsolete` and `modified` when given validated evidence,
including file/directory transitions.

`InstallationStateStore` and `InstallationBaselineValidator` provide the internal
baseline boundary. Version 1 records live below `var/lsm/installation-state`,
keyed by the resolved active manifest/lock paths relative to the project root.
Moving the project together with its configuration and state preserves that identity.
Each record keeps raw lock
provenance and its validated inventory, including explicit unknown executable
expectations. Reads and candidate validation do not create state. Corrupt,
foreign or symlinked state cannot be replaced implicitly; `previousLock` is
rejected whenever valid stored evidence already exists.

A first-use candidate must prove every existing candidate-managed file against
the previous or target lock. Missing members and resumed mixtures are allowed;
changed members and unsafe obsolete paths block migration. The internal promotion
primitive requires complete final verification, rechecks actual files, flushes a
temporary state file and atomically replaces the baseline with an operation UUID.
A failure before replacement preserves the previous record. It never writes the
manifest, lock or managed files. Callers must serialize installation operations;
the checks do not provide compare-and-swap against arbitrary external writers.

## Guarded installation restoration

Runnable consumer examples and the complete exported result/diagnostic contract
are maintained in the [programmatic API guide](../../programmatic-api.md).

`runRestoreInstallation()` targets the existing local lock. It accepts no update,
force or confirmation policy and never rewrites the manifest or lock. A fully
matching installation can establish its baseline without source access. Repair
otherwise stages and checks bytes from exact locked commits, including complete
skill tree digests, before managed writes. All managed kinds and configured
skill destinations use the same guarded journal session. Known conflicts block
every managed write; unchanged obsolete files are removed individually and
unmanaged extras remain. Directory replacement requires proven old descendants
and rechecks empty directories before removal.

Inspection also returns sorted `unmanagedExtras` within managed skill trees.
Ordinary extras do not change compliance; symbolic links are reported without
following them. Migration rejection preserves all blocking path results.

Each mutation rechecks the observed hash, executable state and existence. A new
file at an absent target, changed content, a symlink or a changed directory
blocks that mutation. Rollback restores only paths still matching the operation's
own result, including expected absence after a deletion, and preserves later
edits. Unknown legacy executable expectations remain unknown; replacement keeps
an existing file's mode when the lock does not specify it.

New files use process-masked creation permissions. Directory rollback restores
recorded permissions exactly. Recovery staging and mutation parents must be on
the same filesystem; unsupported cross-device layouts fail before any managed
mutation, including obsolete-file removal.

Before managed writes, a configuration-scoped `.pending.json` intent records
the operation UUID, target and validated historical evidence. Final verification
and atomic baseline replacement commit the installation. Failure before that
replacement preserves the old baseline. A hard interruption can leave mixed A/B
files; retry uses the pending evidence and rechecks real files before continuing.
An interruption after replacement keeps the verified new baseline and retries
matching recovery cleanup. If only managed files are missing, retry first clears
that matching intent, then repairs them in a new guarded operation. Local edits
still block both cleanup and repair. If configuration changes while intent remains,
restore the operation's configuration before retrying. Corrupt evidence or edited
recovery material requires explicit reconciliation and is never bypassed.

Results include `changes`, `targetIdentity`, `baselineOrigin`, `baselineWritten`
and `recoveryPending`. `completed` means the target passed final verification and
its baseline was committed. Cleanup failure still returns `completed` with
`baselineWritten: true`, `recoveryPending: true` and a diagnostic; retry restoration
to finish cleanup. New edits discovered on that retry remain protected.
`partial` reports changes that could not be rolled back safely and keeps recovery
intent. A failed operation with successful rollback returns `error` with no
remaining applied file changes.
Preflight errors before mutation also return `error` with empty `changes`.
`recoveryPending` is `null` when the intent path cannot be inspected safely;
`false` means its absence was confirmed, including when input contents are invalid.

Consumers must serialize calls for an installation. Immediate guards narrow the
interval between observation and mutation; they cannot prevent arbitrary writers
from changing a path after its last check, during a rename, or after final
verification. This is process-interruption recovery, not a filesystem-wide
transaction or a guarantee against power loss on every filesystem.

## TODO

- Consider future subagent publishing separately; it is not part of the current
  synchronization contract.
