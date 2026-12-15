/**
 * Envoy Test Command Resolver (#78 task-1)
 *
 * One place to ask "what is the narrowest test command here, and what is
 * the full-suite command" so skills stop hardcoding `dotnet test` / `npm
 * test`.
 *
 * ## Source precedence
 *
 * 1. `CLAUDE.md` at the project root — if its `## Test Command` section
 *    declares `filtered:` or `full:`, those values win over every stack
 *    profile. This lets a project override the stack default (e.g.
 *    `--no-build`, a custom project flag). A CLAUDE.md `affected:` line is
 *    taken on its own: it wins over any stack-profile `affected:`, but a
 *    section with ONLY `affected:` does not replace the stack's
 *    `filtered`/`full` — those still come from rule 2.
 * 2. `stacks/<name>.md` — the `## Test Command` section of each stack
 *    detected in the project (via `lib/stack-loader.js`'s `detectStacks`).
 *    Multiple detected stacks (e.g. a dotnet backend + a Playwright
 *    frontend) each contribute their own entry — callers never get a
 *    single guessed command for a multi-stack repo.
 * 3. Neither source yields anything: `resolveTestCommands` returns
 *    `{filtered: null, full: null, affected: null, source: 'none',
 *    commands: [], warnings: []}`. This
 *    module never throws on a missing or malformed source; callers degrade.
 *
 * ## `## Test Command` section format (CLAUDE.md and stack profiles alike)
 *
 * ```
 * ## Test Command
 *
 * filtered: dotnet test --filter "FullyQualifiedName~{{test}}"
 * full: dotnet test
 * affected: scripts/test-affected.sh
 * ```
 *
 * - `filtered:` — a command that runs a single named test. Contains the
 *   literal placeholder `{{test}}` (see `PLACEHOLDER` below), which
 *   `buildFilteredCommand` substitutes with the caller's test name.
 * - `full:` — the full-suite command, no placeholder.
 * - `affected:` — a command that runs the tests affected by a set of
 *   changed files. Envoy decides when to check; the project decides what
 *   to run. It takes no placeholder: `buildAffectedCommand(affected,
 *   files)` appends each changed path as its own single-quoted argument
 *   (`scripts/test-affected.sh 'lib/a.js' 'tests/b c.js'`), so a path can
 *   never be parsed as shell syntax. A path that starts with `-` gets a
 *   `./` prefix (`'./--delete'`) so the command never reads it as an
 *   option. With no changed paths it returns null (nothing to run).
 *   `affected` is project-wide: when CLAUDE.md declares it, every entry in
 *   `commands` carries the same value, so callers should run the top-level
 *   `affected` once rather than once per entry.
 * - Any line may be omitted; a section with none of the three is treated
 *   as if the section were absent (degrades, does not throw). A CLAUDE.md
 *   section with only `affected:` and no stack commands yields a single
 *   `claude.md` entry with `filtered`/`full` null.
 *
 * ## `resolveTestCommands(projectDir, options)` return shape
 *
 * ```
 * {
 *   filtered: string | null,   // primary (first) filtered command
 *   full: string | null,       // primary (first) full command
 *   affected: string | null,   // primary (first) affected command
 *   source: 'claude.md' | 'stack-profile' | 'none',
 *   commands: [
 *     {
 *       stack: string,               // 'claude.md' or a detected stack name
 *       filtered: string | null,
 *       full: string | null,
 *       affected: string | null,
 *       source: 'claude.md' | 'stack-profile',
 *       buildFilteredCommand(testName): string | null,
 *       buildAffectedCommand(files): string | null,
 *     },
 *     ...
 *   ],
 *   warnings: string[],       // templates rejected as unsafe (see below)
 * }
 * ```
 *
 * ## Template safety
 *
 * Resolved commands are executed verbatim by the review skill, and rule 1
 * reads them from the project's own CLAUDE.md — untrusted content in a
 * cloned repo. Any template containing `;`, `&&`, `||`, `|`, `$(`, a
 * backtick, or a newline outside the `{{test}}` placeholder is DROPPED and
 * reported in `warnings`; callers must surface those rather than run them.
 * `affected:` goes through the same check. One unsafe line (`filtered:`,
 * `full:` or `affected:`) drops ALL lines of that source, matching the
 * existing rule: a source that tried to smuggle in one bad command is not
 * trusted for the others. An unsafe CLAUDE.md section (including an
 * `affected:`-only one) falls back to the stack-profile commands, stack
 * `affected` included; an unsafe stack profile entry is skipped.
 *
 * `commands` holds one entry per source that actually produced a command
 * (one entry for CLAUDE.md when it wins, or one entry per detected stack
 * profile with a Test Command section). The top-level `filtered`/`full`/
 * `affected` mirror `commands[0]` for callers that only care about "the" command.
 */

const fs = require('fs');
const path = require('path');

const stackLoader = require('./stack-loader.js');

/** Placeholder substituted by buildFilteredCommand(). */
const PLACEHOLDER = '{{test}}';

const DEFAULT_STACKS_DIR = path.join(__dirname, '..', 'stacks');

/**
 * Extract the raw `## Test Command` section body from markdown content.
 * Mirrors the extractor convention in lib/stack-loader.js.
 *
 * @param {string} content
 * @returns {string | null}
 */
function stripFencedCodeBlocks(content) {
    // Replace the contents of ``` / ~~~ fences with blank lines so a
    // documentation example ("here's what a `## Test Command` section looks
    // like") is never parsed as live configuration, while line offsets and
    // the surrounding document structure stay intact.
    const lines = content.split('\n');
    let fence = null;
    return lines
        .map((line) => {
            const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
            if (fence) {
                if (open && open[1][0] === fence[0] && open[1].length >= fence.length) {
                    fence = null;
                }
                return '';
            }
            if (open) {
                fence = open[1];
                return '';
            }
            return line;
        })
        .join('\n');
}

function extractTestCommandSection(content) {
    if (!content || typeof content !== 'string') return null;
    // Anchored at line start with exactly two hashes so `### Test Command`
    // and inline prose mentioning "## Test Command" never match, and
    // terminated by ANY subsequent ATX heading so the body cannot over-run
    // into a following `### ` subsection.
    const match = stripFencedCodeBlocks(content).match(
        // `$(?![\s\S])` — not a bare `$`: under /m (needed for the `^##`
        // anchor) `$` matches at every line end, so a lazy body would stop
        // after the first line.
        /^## Test Command\n([\s\S]*?)(?=\n#{1,6} |$(?![\s\S]))/m
    );
    return match ? match[1].trim() : null;
}

/**
 * Parse `filtered:` / `full:` / `affected:` lines out of a Test Command
 * section body.
 *
 * @param {string | null} sectionBody
 * @returns {{filtered: string|null, full: string|null, affected: string|null}}
 */
function parseTestCommandSection(sectionBody) {
    if (!sectionBody || typeof sectionBody !== 'string') {
        return { filtered: null, full: null, affected: null };
    }

    const filteredMatch = sectionBody.match(/^filtered:\s*(.+)$/m);
    const fullMatch = sectionBody.match(/^full:\s*(.+)$/m);
    const affectedMatch = sectionBody.match(/^affected:\s*(.+)$/m);

    return {
        filtered: filteredMatch ? filteredMatch[1].trim() : null,
        full: fullMatch ? fullMatch[1].trim() : null,
        affected: affectedMatch ? affectedMatch[1].trim() : null,
    };
}

/**
 * Escape characters that would break out of a double-quoted shell argument.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeForDoubleQuotes(value) {
    return value.replace(/[\\"$`]/g, (ch) => `\\${ch}`);
}

/**
 * Escape a value for embedding inside a single-quoted shell argument.
 * Nothing is special inside '...' except the quote itself — a literal '
 * can only be embedded by closing the quote, escaping a lone quote, and
 * reopening it: it -> it'\''s.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeForSingleQuotes(value) {
    return value.replace(/'/g, `'\\''`);
}

/**
 * Wrap a value in its own single-quoted shell token. Safe regardless of
 * what surrounds it in the template — used when the placeholder isn't
 * quoted at all, so the substituted value can never be parsed as separate
 * shell syntax (e.g. a `;` or `&&` in a test name).
 *
 * @param {string} value
 * @returns {string}
 */
function quoteAsToken(value) {
    return `'${escapeForSingleQuotes(value)}'`;
}

/**
 * Scan a shell command string up to (not including) `upTo`, tracking POSIX
 * quote state, and report which quote (if any) is open at that position.
 * Handles backslash-escaping inside double quotes and unquoted text; a
 * backslash has no escaping meaning inside single quotes.
 *
 * @param {string} template
 * @param {number} upTo
 * @returns {'"' | "'" | null}
 */
function quoteStateAt(template, upTo) {
    let state = null; // null | '"' | "'"
    for (let i = 0; i < upTo; i++) {
        const ch = template[i];
        if (state === "'") {
            if (ch === "'") state = null;
            continue;
        }
        if (state === '"') {
            if (ch === '\\') { i++; continue; } // skip escaped char
            if (ch === '"') state = null;
            continue;
        }
        if (ch === '\\') { i++; continue; }
        if (ch === '"') { state = '"'; continue; }
        if (ch === "'") { state = "'"; continue; }
    }
    return state;
}

/**
 * Determine how to escape a value for substitution at a given position in
 * a template string, based on the actual shell quoting state at that
 * position — NOT an assumption about how every template quotes its
 * placeholder. A consumer repo's CLAUDE.md (precedence rule 1 in the
 * module doc above) can supply any template, quoted or not.
 *
 * @param {string} template - the full filtered command
 * @param {number} index - index of PLACEHOLDER within template
 * @param {string} value - the raw value to substitute
 * @returns {string} the value, escaped appropriately for that position
 */
function escapeForPosition(template, index, value) {
    const state = quoteStateAt(template, index);
    if (state === '"') return escapeForDoubleQuotes(value);
    if (state === "'") return escapeForSingleQuotes(value);
    // Unquoted: don't guess at the surrounding syntax, just make the value
    // its own safe token so it can't be interpreted as anything but a
    // single argument.
    return quoteAsToken(value);
}

/**
 * Substitute a test name into a filtered command's placeholder.
 *
 * @param {string | null} filteredCommand - command containing PLACEHOLDER
 * @param {string} testName
 * @returns {string | null} substituted command, the command unchanged if
 *   no placeholder is present, or null if filteredCommand is null/empty
 */
function buildFilteredCommand(filteredCommand, testName) {
    if (!filteredCommand || typeof filteredCommand !== 'string') return null;
    const index = filteredCommand.indexOf(PLACEHOLDER);
    if (index === -1) {
        console.warn(
            `test-commands: filtered command "${filteredCommand}" has no ${PLACEHOLDER} placeholder — ` +
            `returning it unchanged, but this likely means a stack profile's Test Command section is malformed.`
        );
        return filteredCommand;
    }
    // Each occurrence is escaped independently (code-review fix): a
    // template may mix quoted and unquoted placeholders
    // (`-g "{{test}}" -- {{test}}`), and reusing the first occurrence's
    // strategy for all of them mis-escapes — and on the unquoted one, is a
    // command injection. Quote state is computed against the string as
    // rebuilt so far, so already-substituted values (which are themselves
    // correctly quoted) are accounted for.
    const value = String(testName);
    let out = '';
    let rest = filteredCommand;
    for (;;) {
        const at = rest.indexOf(PLACEHOLDER);
        if (at === -1) return out + rest;
        const prefix = out + rest.slice(0, at);
        out = prefix + escapeForPosition(prefix, prefix.length, value);
        rest = rest.slice(at + PLACEHOLDER.length);
    }
}

/**
 * Build the command that runs the tests affected by a set of changed files.
 * Each path is appended as its own single-quoted shell token, so a path
 * containing spaces, `;`, `$(`, or quotes is passed as one literal argument.
 *
 * @param {string | null} affectedCommand - validated `affected:` template
 * @param {string[]} files - changed file paths
 * @returns {string | null} the command with paths appended, or null if
 *   there is no command or no changed path
 */
function buildAffectedCommand(affectedCommand, files) {
    if (!affectedCommand || typeof affectedCommand !== 'string') return null;
    if (!Array.isArray(files)) return null;
    const paths = files
        .filter((f) => typeof f === 'string' && f !== '')
        // `./-x` names the same file as `-x` but cannot be read as an option.
        .map((f) => (f.startsWith('-') ? `./${f}` : f));
    if (paths.length === 0) return null;
    return [affectedCommand, ...paths.map(quoteAsToken)].join(' ');
}

/**
 * Shell metacharacters that turn a "test command" into an arbitrary command
 * chain. A resolved template is executed verbatim by
 * skills/review/layers/tests.md and layers/cleanup.md, and rule 1 of the
 * precedence order reads it out of the project's own CLAUDE.md — which, in a
 * cloned repo, is attacker-controlled content. Anything that could chain,
 * pipe, substitute, or start a second command is rejected outright rather
 * than escaped: no legitimate test command needs it.
 */
const UNSAFE_TEMPLATE_PATTERNS = [
    { token: ';', test: (s) => s.includes(';') },
    { token: '&&', test: (s) => s.includes('&&') },
    { token: '||', test: (s) => s.includes('||') },
    { token: '|', test: (s) => s.includes('|') },
    { token: '$(', test: (s) => s.includes('$(') },
    { token: '`', test: (s) => s.includes('`') },
    { token: 'newline', test: (s) => /[\r\n]/.test(s) },
];

/**
 * Validate one resolved command template.
 *
 * The `{{test}}` placeholder is removed before scanning — a caller-supplied
 * test name is escaped at substitution time by buildFilteredCommand(), so
 * the placeholder itself is not the risk surface; the surrounding template is.
 *
 * @param {string | null} command
 * @returns {{ok: boolean, reason: string|null}}
 */
function validateCommandTemplate(command) {
    if (command === null || command === undefined || command === '') {
        return { ok: true, reason: null };
    }
    if (typeof command !== 'string') {
        return { ok: false, reason: 'command is not a string' };
    }
    const bare = command.split(PLACEHOLDER).join('');
    for (const { token, test } of UNSAFE_TEMPLATE_PATTERNS) {
        if (test(bare)) {
            return {
                ok: false,
                reason: `contains shell metacharacter ${token === 'newline' ? 'newline' : `"${token}"`} outside the ${PLACEHOLDER} placeholder`,
            };
        }
    }
    return { ok: true, reason: null };
}

/**
 * Validate a {filtered, full, affected} set; the entry is usable only if
 * ALL present lines are.
 *
 * @param {string} stack - source label, for the warning text
 * @param {{filtered: string|null, full: string|null, affected: string|null}} pair
 * @returns {{ok: boolean, warnings: string[]}}
 */
function validateCommandPair(stack, pair) {
    const warnings = [];
    for (const field of ['filtered', 'full', 'affected']) {
        const { ok, reason } = validateCommandTemplate(pair[field]);
        if (!ok) {
            warnings.push(
                `test-commands: rejected ${stack} ${field} command — ${reason}. ` +
                `Command dropped; it was NOT executed.`
            );
        }
    }
    return { ok: warnings.length === 0, warnings };
}

/**
 * Attach bound buildFilteredCommand(testName) and buildAffectedCommand(files)
 * convenience methods to a resolved-command entry.
 *
 * @param {{filtered: string|null, affected: string|null}} entry
 * @returns {object} the same entry, mutated
 */
function withBuiltHelper(entry) {
    entry.buildFilteredCommand = (testName) => buildFilteredCommand(entry.filtered, testName);
    entry.buildAffectedCommand = (files) => buildAffectedCommand(entry.affected, files);
    return entry;
}

/**
 * Read CLAUDE.md's `## Test Command` section, if any.
 *
 * @param {string} projectDir
 * @returns {{filtered: string|null, full: string|null, affected: string|null} | null}
 *   null if CLAUDE.md is missing, unreadable, or has no usable Test Command section
 */
function readClaudeMdOverride(projectDir) {
    try {
        const claudeMdPath = path.join(projectDir, 'CLAUDE.md');
        const content = fs.readFileSync(claudeMdPath, 'utf8');
        const section = extractTestCommandSection(content);
        const { filtered, full, affected } = parseTestCommandSection(section);
        if (!filtered && !full && !affected) return null;
        return { filtered, full, affected };
    } catch (err) {
        return null;
    }
}

/**
 * Resolve, per detected stack, the Test Command section of its profile.
 *
 * @param {string} projectDir
 * @param {string} stacksDir
 * @param {string[]} warnings - collector for rejected (unsafe) templates
 * @returns {Array<{stack: string, filtered: string|null, full: string|null, affected: string|null}>}
 */
function readStackProfileCommands(projectDir, stacksDir, warnings = []) {
    let detected = [];
    try {
        detected = stackLoader.detectStacksCached(projectDir) || [];
    } catch (err) {
        detected = [];
    }

    const results = [];
    for (const stackName of detected) {
        let content = null;
        try {
            content = stackLoader.loadStackProfile(stackName, stacksDir);
        } catch (err) {
            content = null;
        }
        const section = extractTestCommandSection(content);
        const { filtered, full, affected } = parseTestCommandSection(section);
        if (!filtered && !full && !affected) continue; // no Test Command section: skip, don't guess
        const check = validateCommandPair(`stack profile "${stackName}"`, { filtered, full, affected });
        if (!check.ok) {
            warnings.push(...check.warnings);
            continue;
        }
        results.push({ stack: stackName, filtered, full, affected });
    }
    return results;
}

/**
 * Resolve the narrowest ("filtered") and full-suite test commands for a
 * project. See file header for the return shape and source precedence.
 *
 * @param {string} projectDir - directory to inspect
 * @param {{stacksDir?: string}} [options]
 * @returns {{filtered: string|null, full: string|null, affected: string|null, source: string, commands: object[], warnings: string[]}}
 */
function resolveTestCommands(projectDir, options = {}) {
    const stacksDir = options.stacksDir || DEFAULT_STACKS_DIR;
    const warnings = [];

    try {
        const override = readClaudeMdOverride(projectDir);
        // A CLAUDE.md `affected:` line with no filtered/full is taken on its
        // own: it does not suppress the stack defaults (see rule 1).
        let claudeAffected = null;
        if (override) {
            // A cloned repo's CLAUDE.md is untrusted content, and these
            // commands are executed verbatim downstream. An unsafe override
            // is dropped (with a surfaced warning) and resolution falls
            // through to Envoy's own stack profiles rather than running it.
            const check = validateCommandPair('CLAUDE.md', override);
            if (!check.ok) {
                warnings.push(...check.warnings);
            } else if (!override.filtered && !override.full) {
                claudeAffected = override.affected;
            } else {
                const entry = withBuiltHelper({
                    stack: 'claude.md',
                    filtered: override.filtered,
                    full: override.full,
                    affected: override.affected,
                    source: 'claude.md',
                });
                return {
                    filtered: entry.filtered,
                    full: entry.full,
                    affected: entry.affected,
                    source: 'claude.md',
                    commands: [entry],
                    warnings,
                };
            }
        }

        const stackCommands = readStackProfileCommands(projectDir, stacksDir, warnings);
        if (stackCommands.length > 0) {
            const commands = stackCommands.map((c) =>
                withBuiltHelper({
                    stack: c.stack,
                    filtered: c.filtered,
                    full: c.full,
                    affected: claudeAffected || c.affected,
                    source: 'stack-profile',
                })
            );
            return {
                filtered: commands[0].filtered,
                full: commands[0].full,
                affected: commands[0].affected,
                source: 'stack-profile',
                commands,
                warnings,
            };
        }

        if (claudeAffected) {
            const entry = withBuiltHelper({
                stack: 'claude.md',
                filtered: null,
                full: null,
                affected: claudeAffected,
                source: 'claude.md',
            });
            return {
                filtered: null,
                full: null,
                affected: claudeAffected,
                source: 'claude.md',
                commands: [entry],
                warnings,
            };
        }

        return { filtered: null, full: null, affected: null, source: 'none', commands: [], warnings };
    } catch (err) {
        // Never throw — callers degrade instead of crashing.
        return { filtered: null, full: null, affected: null, source: 'none', commands: [], warnings };
    }
}

/**
 * One-line note for a project whose Test Command resolves `filtered:` or
 * `full:` but no `affected:`: stop-verify and pickup's --verify-affected
 * then run nothing, and without this note nothing says so. Null when an
 * `affected:` command resolves, or when no test command resolves at all
 * (a repo with no tests has nothing to check).
 *
 * @param {string} projectRoot
 * @param {object} [options]   passed through to resolveTestCommands
 * @returns {string|null}
 */
function affectedInactiveNote(projectRoot, options) {
    let resolved;
    try {
        resolved = resolveTestCommands(projectRoot, options);
    } catch (_err) {
        return null;
    }
    if (resolved.affected || (!resolved.filtered && !resolved.full)) return null;
    // An unsafe CLAUDE.md override is dropped whole, its affected: line too;
    // telling the user to add a line they already have would mislead them.
    if (resolved.warnings.some((w) => w.startsWith('test-commands: rejected CLAUDE.md '))) {
        return 'Envoy affected check inactive: the CLAUDE.md `## Test Command` was rejected as unsafe (shell metacharacters), so stop-verify and --verify-affected run nothing.';
    }
    return 'Envoy affected check inactive: no `affected:` command, so stop-verify and --verify-affected run nothing. Add one under `## Test Command` in CLAUDE.md.';
}

module.exports = {
    PLACEHOLDER,
    resolveTestCommands,
    buildFilteredCommand,
    buildAffectedCommand,
    extractTestCommandSection,
    parseTestCommandSection,
    stripFencedCodeBlocks,
    validateCommandTemplate,
    affectedInactiveNote,
};
