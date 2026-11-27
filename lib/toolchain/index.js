import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const realFs = {
  read(file) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  exists(file) {
    return existsSync(file);
  },
};

/**
 * Lockfile → package manager. Order matters only for repositories that carry
 * more than one, where the most specific tool wins.
 *
 * The predecessor to this skill preferred `yarn` whenever package.json had a
 * test script, which runs the wrong tool in every pnpm and bun repository and
 * fails outright when yarn is not installed.
 */
const JS_LOCKFILES = [
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

const RUN_PREFIX = { bun: 'bun run', pnpm: 'pnpm run', yarn: 'yarn run', npm: 'npm run' };

const SCRIPT_ALIASES = {
  test: ['test', 'tests', 'test:unit', 'unit'],
  typecheck: ['typecheck', 'type-check', 'check-types', 'lint:tsc', 'types:check'],
  lint: ['lint', 'lint:check', 'lint:src', 'eslint', 'biome', 'check'],
  format: ['format', 'fmt', 'format:check', 'prettier'],
};

function detectJavaScript(root, fs) {
  const manifest = fs.read(path.join(root, 'package.json'));
  if (manifest === null) return null;

  let scripts = {};
  try {
    scripts = JSON.parse(manifest).scripts ?? {};
  } catch {
    return null;
  }

  const [, manager] = JS_LOCKFILES.find(([file]) => fs.exists(path.join(root, file))) ?? [null, 'npm'];
  const prefix = RUN_PREFIX[manager];

  const pick = (kind) => {
    const found = SCRIPT_ALIASES[kind].find((name) => typeof scripts[name] === 'string');
    if (!found) return null;
    // `npm test` is the only one with a bare form worth using; the rest go
    // through `run` so a script named `check` works the same everywhere.
    if (kind === 'test' && found === 'test' && manager === 'npm') return 'npm test';
    return `${prefix} ${found}`;
  };

  return {
    ecosystem: 'javascript',
    manager,
    via: `package.json + ${manager}`,
    test: pick('test'),
    typecheck: pick('typecheck'),
    lint: pick('lint'),
    format: pick('format'),
  };
}

function detectPython(root, fs) {
  const pyproject = fs.read(path.join(root, 'pyproject.toml'));
  const hasPytestConfig = ['pytest.ini', 'tox.ini', 'setup.cfg'].some((file) =>
    fs.exists(path.join(root, file)),
  );
  if (pyproject === null && !hasPytestConfig) return null;

  const runner = fs.exists(path.join(root, 'uv.lock'))
    ? 'uv run'
    : fs.exists(path.join(root, 'poetry.lock'))
      ? 'poetry run'
      : fs.exists(path.join(root, 'Pipfile.lock'))
        ? 'pipenv run'
        : null;
  const prefix = runner ? `${runner} ` : '';
  const usesRuff = /\[tool\.ruff/.test(pyproject ?? '') || fs.exists(path.join(root, 'ruff.toml'));
  const usesMypy = /\[tool\.mypy/.test(pyproject ?? '') || fs.exists(path.join(root, 'mypy.ini'));

  return {
    ecosystem: 'python',
    manager: runner ?? 'system',
    via: pyproject !== null ? 'pyproject.toml' : 'pytest config',
    test: `${prefix}pytest -q`,
    typecheck: usesMypy ? `${prefix}mypy .` : null,
    lint: usesRuff ? `${prefix}ruff check .` : null,
    format: usesRuff ? `${prefix}ruff format .` : null,
  };
}

const SIMPLE_ECOSYSTEMS = [
  {
    marker: 'go.mod',
    ecosystem: 'go',
    commands: { test: 'go test ./...', lint: 'go vet ./...', format: 'gofmt -l -w .' },
  },
  {
    marker: 'Cargo.toml',
    ecosystem: 'rust',
    commands: { test: 'cargo test', lint: 'cargo clippy -- -D warnings', format: 'cargo fmt' },
  },
  {
    marker: 'Package.swift',
    ecosystem: 'swift',
    commands: { test: 'swift test', lint: null, format: null },
  },
  {
    marker: 'pom.xml',
    ecosystem: 'java',
    commands: { test: 'mvn -q test', lint: null, format: null },
  },
  {
    marker: 'build.gradle.kts',
    ecosystem: 'java',
    commands: { test: './gradlew test', lint: null, format: null },
  },
  {
    marker: 'build.gradle',
    ecosystem: 'java',
    commands: { test: './gradlew test', lint: null, format: null },
  },
  {
    marker: 'mix.exs',
    ecosystem: 'elixir',
    commands: { test: 'mix test', lint: 'mix credo', format: 'mix format' },
  },
  {
    marker: 'Gemfile',
    ecosystem: 'ruby',
    commands: { test: 'bundle exec rspec', lint: 'bundle exec rubocop', format: null },
  },
];

function detectMakefile(root, fs) {
  const makefile = fs.read(path.join(root, 'Makefile')) ?? fs.read(path.join(root, 'makefile'));
  if (makefile === null) return null;

  const target = (name) => new RegExp(`^${name}:`, 'm').test(makefile);
  if (!target('test') && !target('typecheck') && !target('lint') && !target('fmt') && !target('format')) return null;

  return {
    ecosystem: 'make',
    manager: 'make',
    via: 'Makefile',
    test: target('test') ? 'make test' : null,
    typecheck: target('typecheck') ? 'make typecheck' : null,
    lint: target('lint') ? 'make lint' : null,
    format: target('format') ? 'make format' : target('fmt') ? 'make fmt' : null,
  };
}

/**
 * Detects how to test, lint and format this repository.
 *
 * A null command means "this project has none", which is a normal answer — many
 * repositories have no linter, and inventing one produces a command that fails
 * and looks like a broken build.
 *
 * Configured commands always win; detection only fills the gaps.
 *
 * Commands come from the primary ecosystem — the one that carries the test
 * suite — or from the Makefile, never from another language's presets. In a
 * JavaScript repository with a small Rust crate, a missing `lint` script means
 * "no lint command", not "run cargo clippy" on a change that never touched Rust,
 * and then "fix" Rust warnings that were never in scope. The other ecosystems'
 * commands are listed under `others`, for a change that does touch them.
 */
export function detectToolchain({ cwd = process.cwd(), fs = realFs, commands = {} } = {}) {
  const root = cwd;
  const languages = [detectJavaScript(root, fs), detectPython(root, fs)].filter(Boolean);

  for (const { marker, ecosystem, commands: preset } of SIMPLE_ECOSYSTEMS) {
    if (fs.exists(path.join(root, marker))) {
      languages.push({ ecosystem, manager: ecosystem, via: marker, ...preset });
    }
  }

  const make = detectMakefile(root, fs);
  const candidates = make ? [...languages, make] : languages;

  const primary = languages.find((candidate) => candidate.test) ??
    languages[0] ??
    make ?? { ecosystem: null, manager: null, via: 'nothing recognized' };
  const sources = [primary, make].filter((candidate, index, list) => candidate && list.indexOf(candidate) === index);
  const resolve = (kind) => {
    if (commands[kind]) return { command: commands[kind], source: 'config' };
    const found = sources.find((candidate) => candidate[kind]);
    return found ? { command: found[kind], source: found.via } : { command: null, source: null };
  };

  return {
    ecosystem: primary.ecosystem,
    manager: primary.manager,
    ecosystems: [primary, ...candidates.filter((candidate) => candidate !== primary)]
      .map((candidate) => candidate.ecosystem)
      .filter(Boolean),
    test: resolve('test'),
    typecheck: resolve('typecheck'),
    lint: resolve('lint'),
    format: resolve('format'),
    others: languages
      .filter((candidate) => candidate !== primary)
      .map(({ ecosystem, via, test, typecheck = null, lint, format }) => ({
        ecosystem,
        via,
        test,
        typecheck,
        lint,
        format,
      })),
  };
}
