<!-- changes-log: packages/agent/CHANGELOG.md -->
### Fixed

- Prompt template arguments containing `$&`, `$'`, `$`` or `$$` are inserted literally into `$ARGUMENTS` and `$@`, and substituted arguments are never rescanned for placeholders ([#8542](https://github.com/code-yeongyu/senpi/issues/8542)).

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- HTML session exports inline the vendored highlight.js and the viewer script byte-for-byte; their `$$`/`$&` sequences were rewritten in every export ([#8542](https://github.com/code-yeongyu/senpi/issues/8542)).
- `@mcp:` resource bodies, rule truncation notices, plugin-root and import-repro paths, source-resolver wildcards, redaction markers and the configured changelog URL keep `$`-sequences literally ([#8542](https://github.com/code-yeongyu/senpi/issues/8542)).

<!-- changes-log: packages/agent/src/changes.md -->
## 2026-12-11 - Prompt template arguments are substituted in one literal pass (senpi#8542)

### What changed

- `packages/agent/src/harness/prompt-templates.ts`: `substituteArgs` fills `$N`, `${@:N[:L]}`, `$ARGUMENTS` and `$@` in one regex pass with a replacer function instead of four chained string replacements.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.

<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-11 - Export template and redaction markers insert values literally (senpi#8542)

### What changed

- `packages/coding-agent/src/core/export-html/index.ts`: `generateHtml` fills `{{NAME}}` placeholders through `fillTemplate`, one pass, each placeholder once, values verbatim.
- `packages/coding-agent/src/core/sensitive-output.ts`: `redactSecrets` inserts a caller-supplied replacement through a replacer function.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/changes.md -->
## 2026-12-11 - Plugin-root and import-repro paths are inserted literally (senpi#8542)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/safety.ts`: the plugin root replaces its token through a replacer function.
- `packages/coding-agent/src/core/extensions/builtin/import-repro.ts`: the rewrite target path is inserted through a replacer function.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/mcp/changes.md -->
## 2026-12-11 - @mcp resource bodies are inserted literally (senpi#8542)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/mcp/resources.ts`: `expandMcpResourceMentions` inserts the `<mcp-resource>` block through a replacer function.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/rules/changes.md -->
## 2026-12-11 - Rule truncation notices name the path literally (senpi#8542)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/rules/rules/truncator.ts`: `truncationNotice` fills `{path}` through a replacer function.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.

<!-- changes-log: packages/coding-agent/src/changes.md -->
## 2026-12-11 - Source-resolver wildcards are inserted literally (senpi#8542)

### What changed

- `packages/coding-agent/src/experimental/source-resolver.ts`: the matched wildcard replaces `*` through a replacer function.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.

<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-12-11 - Changelog URL template takes the version literally (senpi#8542)

### What changed

- `packages/coding-agent/src/utils/version-check.ts`: `getReleaseChangelogUrl` fills `{version}` through a replacer function.

### Why

- `String.prototype.replace` / `replaceAll` with a string value expands `$&`, `$'`, `` $` `` and `$$` (ECMAScript `GetSubstitution`), so text this code does not author was rewritten on insertion (senpi#8542).

### Why an extension could not handle it

- The substitution happens inside this module before any hook sees the result.

### Expected merge conflict zones

- LOW: the one changed call per file.
