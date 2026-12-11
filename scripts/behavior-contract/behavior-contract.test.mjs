import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MUTANT_MARKER,
  evaluate,
  extractItems,
  loadContract,
  prove,
  proveProblems,
  recoverJournal,
  reportFromStdout,
  suiteMatchesFile,
} from './behavior-contract.mjs';

const SetupErrorLike = { name: 'Error', message: /runner fake/ };
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'behavior-contract.mjs');

const SOURCE = `export function refresh(session) {
  if (session.revoked) throw new Error('revoked');
  if (session.expired) throw new Error('expired');
  return 'token';
}
`;

const TESTS = `import { refresh } from '../src/session.mjs';
import assert from 'node:assert/strict';

export const tests = [
  {
    name: 'refresh returns a token for a live session [claim:refresh.ok]',
    run: () => assert.equal(refresh({}), 'token'),
  },
  {
    name: 'refresh refuses a revoked session [claim:refresh.revoked]',
    run: () => assert.throws(() => refresh({ revoked: true }), /revoked/),
  },
  {
    name: 'refresh handles an expired session [claim:refresh.expired]',
    run: () => {
      try {
        refresh({ expired: true });
      } catch {
        // vacuous on purpose: passes whether or not the guard exists
      }
    },
  },
];
`;

/** Minimal test runner that writes a Jest-shaped JSON report. */
const RUNNER = `import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const report = args.find((arg) => arg.startsWith('--report=')).slice('--report='.length);
const filterArg = args.find((arg) => arg.startsWith('--filter='));
const filter = filterArg ? new RegExp(filterArg.slice('--filter='.length)) : null;
if (filter && process.env.BEHAVIOR_CONTRACT_TEST_KILL) process.kill(process.ppid, 'SIGKILL');
const testResults = [];
for (const file of args.filter((arg) => !arg.startsWith('--'))) {
  const assertionResults = [];
  try {
    const { tests } = await import(pathToFileURL(resolve(file)).href);
    for (const entry of tests) {
      if (filter && !filter.test(entry.name)) continue;
      let status = 'passed';
      try {
        entry.run();
      } catch {
        status = 'failed';
      }
      assertionResults.push({ fullName: entry.name, status });
    }
  } catch {
    // an unloadable file reports no assertions, like a suite that failed to compile
  }
  testResults.push({ name: resolve(file), assertionResults });
}
writeFileSync(report, JSON.stringify({ testResults }));
`;

/**
 * A runner shaped like a bundling builder (Angular's unit-test): files come as `--include=<file>`,
 * the report goes to stdout after build output, each suite is named after its bundle, and a file
 * that does not load prints no report at all.
 */
const BUNDLING_RUNNER = `import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const files = process.argv.slice(2).filter((arg) => arg.startsWith('--include=')).map((arg) => arg.slice('--include='.length));
console.log('Building...');
console.log('{"level":"info","message":"a log line that is JSON but not the report"}');
const testResults = [];
for (const file of files) {
  let tests;
  try {
    ({ tests } = await import(pathToFileURL(resolve(file)).href));
  } catch {
    console.log('Application bundle generation failed.');
    process.exit(1);
  }
  const assertionResults = tests.map((entry) => {
    try {
      entry.run();
      return { fullName: entry.name, status: 'passed' };
    } catch {
      return { fullName: entry.name, status: 'failed' };
    }
  });
  const bundle = 'spec-' + file.replace(/^test\\//, '').replace(/\\.mjs$/, '').split('/').join('-') + '.js';
  testResults.push({ name: resolve('dist/test-out/run-1', bundle), assertionResults });
}
console.log(JSON.stringify({ numTotalTestSuites: testResults.length, testResults }));
`;

function baseContract() {
  return {
    feature: 'fixture',
    dimensions: [
      {
        id: 'rejections',
        extractor: 'regex',
        files: ['src/session.mjs'],
        pattern: "throw new Error\\('([a-z]+)'\\)",
        minCount: 2,
        canary: 'revoked',
      },
    ],
    runners: {
      fake: {
        run: [process.execPath, 'runner.mjs', '--report={report}', '{files}'],
        filter: ['--filter={pattern}'],
      },
    },
    claims: [
      {
        id: 'refresh.ok',
        statement: 'a live session gets a token',
        polarity: 'positive',
        proof: { runner: 'fake', file: 'test/session.test.mjs' },
        control: { file: 'src/session.mjs', find: "return 'token';", replace: "return '';" },
      },
      {
        id: 'refresh.revoked',
        statement: 'a revoked session is refused',
        polarity: 'negative',
        covers: ['rejections:revoked'],
        proof: { runner: 'fake', file: 'test/session.test.mjs' },
        control: { file: 'src/session.mjs', find: 'if (session.revoked)', replace: 'if (false)' },
      },
      {
        id: 'refresh.expired',
        statement: 'an expired session is refused',
        polarity: 'negative',
        covers: ['rejections:expired'],
        proof: { runner: 'fake', file: 'test/session.test.mjs' },
        control: { file: 'src/session.mjs', find: 'if (session.expired)', replace: 'if (false)' },
      },
    ],
  };
}

function fixture(mutateContract = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'behavior-contract-test-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/session.mjs'), SOURCE);
  writeFileSync(join(root, 'test/session.test.mjs'), TESTS);
  writeFileSync(join(root, 'runner.mjs'), RUNNER);
  const contract = baseContract();
  mutateContract(contract);
  const contractPath = join(root, 'fixture.contract.json');
  writeFileSync(contractPath, JSON.stringify(contract));
  return { root, contractPath };
}

function kinds(mutateContract) {
  const { root, contractPath } = fixture(mutateContract);
  try {
    const loaded = loadContract(contractPath);
    return evaluate(loaded.contract, loaded.root).problems.map((problem) => problem.kind);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function cli(contractPath, command, ...extra) {
  return spawnSync(process.execPath, [CLI, command, `--contract=${contractPath}`, ...extra], {
    encoding: 'utf8',
  });
}

test('a contract that covers every extracted item is clean', () => {
  assert.deepEqual(kinds(), []);
});

test('an extracted item with no claim, exclusion or known gap is UNCOVERED', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[2].covers = [];
    }),
    ['UNCOVERED'],
  );
});

test('an exclusion with a reason closes the gap; a known gap needs its ceiling', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[2].covers = [];
      contract.exclusions = [{ item: 'rejections:expired', reason: 'checked upstream' }];
    }),
    [],
  );
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[2].covers = [];
      contract.knownGaps = [{ item: 'rejections:expired', reason: 'not tested yet' }];
    }),
    ['CEILING_EXCEEDED'],
  );
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[2].covers = [];
      contract.knownGaps = [{ item: 'rejections:expired', reason: 'not tested yet' }];
      contract.ceilings = { knownGaps: 1 };
    }),
    [],
  );
});

test('a ceiling above the real count must be lowered', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.ceilings = { knownGaps: 3 };
    }),
    ['CEILING_NOT_LOWERED'],
  );
});

test('registries and covers are two-sided: stale and redundant entries fail', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[1].covers.push('rejections:gone');
    }),
    ['STALE_COVER'],
  );
  assert.deepEqual(
    kinds((contract) => {
      contract.exclusions = [{ item: 'rejections:gone', reason: 'removed long ago' }];
    }),
    ['STALE_REGISTRY'],
  );
  assert.deepEqual(
    kinds((contract) => {
      contract.exclusions = [{ item: 'rejections:revoked', reason: 'also claimed' }];
    }),
    ['REDUNDANT_REGISTRY'],
  );
});

test('a claim whose tag is in no test title, and a tag for no claim, both fail', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[1].id = 'refresh.renamed';
    }),
    ['PROOF_TAG_MISSING', 'STALE_TAG'],
  );
});

test('a control anchor that is missing or ambiguous is stale', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[1].control.find = 'if (session.deleted)';
    }),
    ['CONTROL_STALE'],
  );
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[1].control.find = 'throw new Error';
    }),
    ['CONTROL_STALE'],
  );
});

test('a polarity rule requires each item of a dimension to have both kinds of claim', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.rules = [{ dimension: 'rejections', requirePolarities: ['negative', 'positive'] }];
    }),
    ['POLARITY_MISSING', 'POLARITY_MISSING'],
  );
});

test('a waived control counts against its ceiling', () => {
  assert.deepEqual(
    kinds((contract) => {
      contract.claims[2].control = { waived: 'equivalent mutant' };
    }),
    ['CEILING_EXCEEDED'],
  );
});

test('prove: a real test kills its mutant, a vacuous test lets it survive, a broken mutant is invalid', () => {
  const { root, contractPath } = fixture((contract) => {
    contract.claims[0].control.replace = 'return (;';
  });
  try {
    const loaded = loadContract(contractPath);
    const outcomes = prove(loaded.contract, loaded.root);
    assert.deepEqual(
      outcomes.map((outcome) => [outcome.id, outcome.proof, outcome.control]),
      [
        ['refresh.ok', 'passed', 'invalid'],
        ['refresh.revoked', 'passed', 'killed'],
        ['refresh.expired', 'passed', 'survived'],
      ],
    );
    assert.deepEqual(
      proveProblems(outcomes).map((problem) => problem.kind),
      ['CONTROL_INVALID', 'CONTROL_SURVIVED'],
    );
    assert.equal(readFileSync(join(root, 'src/session.mjs'), 'utf8'), SOURCE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prove: a runner that reports on stdout under bundle names gives the same verdicts', () => {
  const { root, contractPath } = fixture((contract) => {
    contract.runners.fake = {
      run: [process.execPath, 'bundling-runner.mjs', '--include={file}'],
      report: 'stdout',
      suiteName: { pattern: '^test/(.*)\\.mjs$', template: 'spec-$1.js', pathSeparator: '-' },
    };
    contract.claims[0].control.replace = 'return (;';
  });
  try {
    writeFileSync(join(root, 'bundling-runner.mjs'), BUNDLING_RUNNER);
    const loaded = loadContract(contractPath);
    const outcomes = prove(loaded.contract, loaded.root);
    assert.deepEqual(
      outcomes.map((outcome) => [outcome.id, outcome.proof, outcome.control]),
      [
        ['refresh.ok', 'passed', 'invalid'],
        ['refresh.revoked', 'passed', 'killed'],
        ['refresh.expired', 'passed', 'survived'],
      ],
    );
    assert.equal(readFileSync(join(root, 'src/session.mjs'), 'utf8'), SOURCE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reportFromStdout finds the report after build output and returns null when there is none', () => {
  const report = { numTotalTestSuites: 1, testResults: [{ name: 'a', assertionResults: [] }] };
  const noisy = `Building...\n{"level":"info"}\n{ not json\n${JSON.stringify(report)}\n`;
  assert.deepEqual(reportFromStdout(noisy), report);
  assert.deepEqual(reportFromStdout(`${JSON.stringify(report)}\nDone in 3s\n`), report);
  assert.deepEqual(reportFromStdout(JSON.stringify(report, null, 2)), report);
  assert.equal(reportFromStdout('Building...\nApplication bundle generation failed.\n'), null);
  assert.equal(reportFromStdout('{"level":"info"}\n'), null);
});

test('suiteMatchesFile: absolute path by default, rewritten bundle name with suiteName', () => {
  const root = resolve('/repo');
  assert.equal(suiteMatchesFile(root, {}, join(root, 'src/a.spec.ts'), 'src/a.spec.ts'), true);
  assert.equal(suiteMatchesFile(root, {}, join(root, 'src/b.spec.ts'), 'src/a.spec.ts'), false);
  const bundling = {
    suiteName: { pattern: '^src/(.*)\\.ts$', template: 'spec-$1.js', pathSeparator: '-' },
  };
  const bundle = join(root, 'dist/test-out/20260101/spec-app-core-guards-auth.guard.spec.js');
  assert.equal(suiteMatchesFile(root, bundling, bundle, 'src/app/core/guards/auth.guard.spec.ts'), true);
  assert.equal(suiteMatchesFile(root, bundling, bundle, 'src/app/core/guards/admin.guard.spec.ts'), false);
  assert.equal(suiteMatchesFile(root, bundling, bundle, 'src/app/core/auth.guard.spec.ts'), false);
});

test('a runner needs a report source and a place for the proof files', () => {
  const broken = (mutate) => {
    const { root, contractPath } = fixture(mutate);
    try {
      assert.throws(() => loadContract(contractPath), SetupErrorLike);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  broken((contract) => {
    contract.runners.fake.run = [process.execPath, 'runner.mjs', '{files}'];
  });
  broken((contract) => {
    contract.runners.fake.run = [process.execPath, 'runner.mjs', '--report={report}'];
  });
  broken((contract) => {
    contract.runners.fake.report = 'stderr';
  });
  broken((contract) => {
    contract.runners.fake.suiteName = { pattern: '^test/' };
  });
  const { root, contractPath } = fixture((contract) => {
    contract.runners.fake = { run: [process.execPath, 'runner.mjs', '--include={file}'], report: 'stdout' };
  });
  try {
    assert.equal(loadContract(contractPath).contract.runners.fake.report, 'stdout');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prove: a failing proof is reported and its control is not run', () => {
  const { root, contractPath } = fixture();
  try {
    writeFileSync(join(root, 'src/session.mjs'), SOURCE.replace("return 'token'", "return 'other'"));
    const loaded = loadContract(contractPath);
    const outcomes = prove(loaded.contract, loaded.root, { only: ['refresh.ok'] });
    assert.deepEqual(outcomes, [{ id: 'refresh.ok', proof: 'failed', control: 'skipped' }]);
    assert.deepEqual(
      proveProblems(outcomes).map((problem) => problem.kind),
      ['PROOF_NOT_PASSING'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a mutated file left by a killed run is restored by the next run and flagged until then', () => {
  const { root, contractPath } = fixture();
  try {
    const loaded = loadContract(contractPath);
    const sourcePath = join(root, 'src/session.mjs');
    const killed = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { loadContract, prove } from ${JSON.stringify(CLI)};
         const { contract, root } = loadContract(${JSON.stringify(contractPath)});
         prove(contract, root, { only: ['refresh.revoked'] });`,
      ],
      { encoding: 'utf8', env: { ...process.env, BEHAVIOR_CONTRACT_TEST_KILL: '1' } },
    );
    assert.equal(killed.signal, 'SIGKILL');
    assert.ok(readFileSync(sourcePath, 'utf8').includes(MUTANT_MARKER));
    assert.deepEqual(
      evaluate(loaded.contract, loaded.root).problems.map((problem) => problem.kind),
      ['CONTROL_STALE', 'MUTANT_LEFT_BEHIND'],
    );

    assert.equal(recoverJournal(loaded.root), sourcePath);
    assert.equal(readFileSync(sourcePath, 'utf8'), SOURCE);
    assert.equal(recoverJournal(loaded.root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: exit 0 when clean, 1 on a policy failure, 2 on a broken extractor', () => {
  const clean = fixture();
  const gap = fixture((contract) => {
    contract.claims[2].covers = [];
  });
  const broken = fixture((contract) => {
    contract.dimensions[0].minCount = 5;
  });
  const noCanary = fixture((contract) => {
    contract.dimensions[0].canary = 'deleted';
  });
  try {
    const ok = cli(clean.contractPath, 'check');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /2 items, 3 claims.*clean/);
    const failed = cli(gap.contractPath, 'check');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /\[UNCOVERED\] rejections:expired/);
    assert.equal(cli(broken.contractPath, 'check').status, 2);
    assert.equal(cli(noCanary.contractPath, 'check').status, 2);
    const proved = cli(clean.contractPath, 'prove', '--json');
    assert.equal(proved.status, 1);
    assert.deepEqual(
      JSON.parse(proved.stdout).problems.map((problem) => problem.id),
      ['refresh.expired'],
    );
    const inventory = cli(clean.contractPath, 'inventory');
    assert.match(inventory.stdout, /rejections:revoked\trefresh\.revoked/);
    const directory = cli(clean.root, 'check', '--json');
    assert.equal(directory.status, 0, directory.stderr);
    assert.equal(JSON.parse(directory.stdout).feature, 'fixture');
    assert.equal(cli(join(clean.root, 'src'), 'check').status, 2);
  } finally {
    for (const made of [clean, gap, broken, noCanary]) {
      rmSync(made.root, { recursive: true, force: true });
    }
  }
});

function resolveTypescript() {
  const roots = [process.cwd(), process.env.BEHAVIOR_CONTRACT_TYPESCRIPT_ROOT].filter(Boolean);
  for (const root of roots) {
    try {
      return createRequire(join(root, 'package.json')).resolve('typescript');
    } catch {
      // try the next root
    }
  }
  return null;
}

test('ts-throw-sites names each site by file, enclosing function, thrown thing and ordinal', (t) => {
  const typescript = resolveTypescript();
  if (typescript === null) {
    t.skip('typescript is not installed here');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'behavior-contract-ts-'));
  process.env.BEHAVIOR_CONTRACT_TYPESCRIPT = typescript;
  try {
    writeFileSync(
      join(root, 'guard.ts'),
      `export class Guard {
  async check(row: { revoked: boolean; expired: boolean }) {
    if (row.revoked) throw new UnauthorizedException('Invalid session');
    if (row.expired) throw await this.failRefresh(row, 'expired', true);
    try {
      return 1;
    } catch (err: unknown) {
      throw err;
    }
  }
  private readonly other = () => {
    throw new UnauthorizedException('a');
    throw new UnauthorizedException('b');
  };
}
`,
    );
    const dimension = {
      id: 'rejections',
      extractor: 'ts-throw-sites',
      files: ['guard.ts'],
      ignoreRethrow: true,
      minCount: 1,
      canary: 'guard.ts#check#UnauthorizedException#1',
    };
    assert.deepEqual(
      [...extractItems({ dimensions: [dimension] }, root).keys()],
      [
        'rejections:guard.ts#check#UnauthorizedException#1',
        'rejections:guard.ts#check#failRefresh:expired#1',
        'rejections:guard.ts#other#UnauthorizedException#1',
        'rejections:guard.ts#other#UnauthorizedException#2',
      ],
    );
    const withRethrow = extractItems({ dimensions: [{ ...dimension, ignoreRethrow: false }] }, root);
    assert.ok(withRethrow.has('rejections:guard.ts#check#rethrow:err#1'));
  } finally {
    delete process.env.BEHAVIOR_CONTRACT_TYPESCRIPT;
    rmSync(root, { recursive: true, force: true });
  }
});
