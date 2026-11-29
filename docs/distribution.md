# Native distribution

Agentic Kit 0.9.0 targets OpenCode 2.4.2. Its root ES module export and
`main` point to `src/index.ts`. The package contains the native TypeScript
sources, the Python structured test adapter, the manifest, README, and
Apache-2.0 license. OpenCode installs runtime dependencies from npm when it
resolves the Git package and loads the TypeScript entry point directly.
The repository package is private to prevent accidental npm publication.
[OpenCode 2.4.2 package resolver](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/util/src/npm.ts) · [Plugin entry resolution](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/plugin/src/host.ts)

## Global and project configuration

Once the public release tag is available, run:

```sh
opencode plugin add 'github:kosumosuSpb/opencode-agentic-kit#v0.9.0'
opencode plugin list
```

`plugin add` installs the package and writes the reference to the global
`opencode.json(c)`. On a cold worktree the first `plugin list` can return
before OpenCode has loaded the plugin inventory. Retry once it settles.
For a project-scoped install, add the equivalent entry
to the project's `opencode.json(c)` and start OpenCode in the worktree.

```json
{
  "plugins": ["github:kosumosuSpb/opencode-agentic-kit#v0.9.0"]
}
```

The entry also accepts the object form with `package` and `options` for the
[Design Validator model](native-roles.md#design-validator-model). For a checkout
with independently prepared dependencies, the package field can point to the
absolute package directory. The CLI `plugin add` command accepts registry and
Git package specifiers, including `git+file:///absolute/repository#v0.9.0`.
OpenCode also supports Git branches and full commits in the reference.
[Configuration and package references in OpenCode 2.4.2](https://github.com/anomalyco/opencode/blob/v2.4.2/services/site/src/docs/content/plugins.mdx)

## Updates and removal

```sh
opencode plugin check 'github:kosumosuSpb/opencode-agentic-kit#v0.9.0'
opencode plugin update 'github:kosumosuSpb/opencode-agentic-kit#v0.9.0'
opencode plugin remove 'github:kosumosuSpb/opencode-agentic-kit#v0.9.0'
```

Use the exact configured package reference as the target. `check` reports
availability and `update` updates that reference. Use `plugin list` to check
the active revision after OpenCode finishes reloading. Branches can track their
upstream ref. Full commit hashes are pinned. A Git tag keeps its selected
release; checking and updating it does not select a different tag. For a
release change, remove the old reference and add the new one. Reapply any
plugin options to the new reference. For a project-scoped installation, edit
or remove the project's own `plugins` entry.

Restart OpenCode after removal or a reference change. Removal unregisters
the global configuration entry. OpenCode may retain a cached package and Kit
keeps the existing project files and state. OpenCode's built-in `/review` is
available again after the Kit command is removed. v0.8.x has a separate installer
and state layout. See [migration instructions](../README.md#переход-с-v08x).
[OpenCode 2.4.2 update command](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/cli/src/commands/handlers/plugin/update.ts) · [Removal command](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/cli/src/commands/handlers/plugin/remove.ts)

## Release verification

Use a clean temporary HOME and XDG environment and a tagged Git repository
with the candidate files. Install through `plugin add` and check the
`agentic-kit.workflow.v0.9` entry, the native role/model metadata, the workflow
commands, and the installed adapter. Check a same-ref update, a change to
another test ref and removal. The FULL gate's local package smoke validates
the archive and adapter using the checkout's already installed dependencies.
Keep the clean install separate from that gate.

Before public release, Git source and package behavior can be exercised
against a local test repository. After publishing, verify the exact public
GitHub tag end to end in an empty OpenCode cache, including public tag
resolution and downloading the package and its registry dependencies.
