# Stack Profiles

Envoy includes 25 technology profiles with best practices, common mistakes, and review checklists.

## How Stack Detection Works

On session start, Envoy scans your project for technology markers:

| File/Pattern | Detected Stacks |
|-------------|-----------------|
| `*.csproj` | dotnet |
| `package.json` with `"react"` | react |
| `tsconfig.json` | typescript |
| `*.bicep` | bicep, azure-container-apps |
| `docker-compose*.yml` | docker-compose |
| `.github/workflows/*.yml` | github-actions |
| Package references | entity-framework, serilog, jwt-oauth, etc. |

## Profile Structure

Each profile in `stacks/<name>.md` has three sections:

### Best Practices
Patterns to follow during implementation. Loaded by `pickup` and `envoy-authoring`'s search-first step.

### Common Mistakes
Anti-patterns with fixes. Loaded by `review` during the AI review layer.

### Review Checklist
What to verify during code review. Used by review agents.

### Test Command (optional)
A profile may declare the commands skills use to run tests, read by `lib/test-commands.js`:

```markdown
## Test Command

filtered: dotnet test --filter "FullyQualifiedName~{{test}}"
full: dotnet test
affected: scripts/test-affected.sh
```

`filtered:` runs one named test and must contain the literal `{{test}}` placeholder; `full:` runs the whole suite; `affected:` runs the tests affected by a set of changed files. `affected:` takes no placeholder: Envoy appends each changed path as its own single-quoted argument (`scripts/test-affected.sh 'lib/a.js' 'tests/b c.js'`); a path that starts with `-` gets a `./` prefix so it is never read as an option; with no changed paths there is nothing to run. Envoy decides when to check; the project decides what to run. Any line may be omitted. A project's root `CLAUDE.md` may declare the same `## Test Command` section, which overrides the stack default (e.g. to add `--no-build`). A valid override that declares `filtered:` or `full:` replaces all detected stack defaults at once — it is not merged per line. A CLAUDE.md `affected:` line is taken on its own: it wins over a stack-profile `affected:`, and a section with only `affected:` keeps the stack's `filtered:`/`full:`. Templates containing shell metacharacters (`;`, `&&`, `||`, `|`, `$(`, backticks, newline) outside the placeholder are rejected and reported as warnings — never executed. One unsafe line (`filtered:`, `full:` or `affected:`) drops all lines of that source; an unsafe override (including an `affected:`-only one) falls back to the stack-profile commands.

## Selective Loading

Envoy 2.0 loads stack profiles selectively to save tokens:

- **By changed files:** Only stacks relevant to files in `git diff` get loaded
- **By section:** Reviews load "Common Mistakes" only, implementation loads "Best Practices" only

```javascript
const { loadStackSection, detectStacksFromDiff } = require('./lib/stack-loader');

// Only stacks for changed files
const stacks = detectStacksFromDiff('main');

// Only the section you need
const mistakes = loadStackSection('dotnet', 'Common Mistakes', stacksDir);
```

## Available Profiles

**Core:** dotnet, react, typescript, postgresql

**Testing:** testing-dotnet (xUnit/Moq/FluentAssertions), testing-playwright

**Infrastructure:** docker-compose, azure-container-apps, azure-static-web-apps, azure-postgresql, bicep, github-actions

**Supporting:** entity-framework, serilog, jwt-oauth, api-patterns, shadcn-radix, react-query, react-hook-form, tailwind, orval, application-insights, health-checks, openapi

**Security:** Always loaded for web applications (dotnet, react, or api-patterns detected)

## Adding a Stack Profile

1. Create `stacks/<name>.md` with Best Practices, Common Mistakes, and Review Checklist sections
2. Add detection rule to `lib/stack-loader.js` STACK_RULES array
3. Add detection pattern to `hooks/session-start.sh`
4. Add `adapters/copilot/templates/instructions/<name>.instructions.md` (condensed, with an `applyTo` glob) — `tests/adapters/copilot-template-drift.test.js` fails without it
