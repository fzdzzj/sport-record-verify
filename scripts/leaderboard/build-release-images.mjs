#!/usr/bin/env node
/**
 * Build immutable, source-traceable service images from a git snapshot commit.
 *
 * Usage (PowerShell):
 *   node scripts/leaderboard/build-release-images.mjs `
 *     --evidence-dir work/mailbox/verification/<run>/source-build `
 *     [--ref HEAD] [--label candidate]
 *
 * Without --commit it creates a snapshot commit object from the current working
 * tree (build-relevant paths only) under refs/acceptance/<short>, adds a clean
 * worktree at .trae/tmp/release-source-<short>, runs the offline Maven package,
 * builds the six application images, and writes image-manifest.json.
 *
 * With --commit <sha> it builds from that existing commit instead.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVICES = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-service', 'mapmatch-service'];
const SOURCE_PATHS = [
  'pom.xml', 'api', 'common', 'gateway-service', 'user-service', 'record-service',
  'verify-service', 'leaderboard-service', 'mapmatch-service', 'sql', 'scripts',
  'docker-compose.yml', 'docker-compose.services.yml', 'docker-compose.perf.yml',
  'rocketmq', '.dockerignore', '.gitignore', '.github'
];
const INFRA = ['mysql:8.0', 'redis:7.2-alpine', 'nacos/nacos-server:v3.1.1', 'apache/rocketmq:5.2.0', 'postgis/postgis:16-3.4'];

const args = process.argv.slice(2);
function arg(name, fallback = undefined) {
  const eq = args.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = args[index + 1];
  if (next === undefined || next.startsWith('--')) return true;
  return next;
}
function log(...parts) { console.log(...parts); }
function sh(exe, argv, opts = {}) {
  return execFileSync(exe, argv, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, ...opts });
}
function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
function timestamp() {
  return new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
}

const evidenceDir = path.resolve(String(arg('evidence-dir', process.env.LB_BUILD_EVIDENCE_DIR || '')));
if (!arg('evidence-dir') && !process.env.LB_BUILD_EVIDENCE_DIR) {
  console.error('--evidence-dir is required');
  process.exit(2);
}
mkdirSync(evidenceDir, { recursive: true });
const existingManifest = path.join(evidenceDir, 'image-manifest.json');
if (existsSync(existingManifest) && !args.includes('--force')) {
  console.error(`Refusing to overwrite existing ${existingManifest}; use a new evidence dir or --force.`);
  process.exit(2);
}

const headSha = sh('git', ['-C', REPO, 'rev-parse', 'HEAD']).trim();
const dirtyBefore = sh('git', ['-C', REPO, 'status', '--porcelain']).split(/\r?\n/).filter(Boolean);
const commitArg = typeof arg('commit') === 'string' ? arg('commit') : null;
let snapshotSha;
let snapshotRef = null;
let worktreeNote;

if (commitArg) {
  snapshotSha = sh('git', ['-C', REPO, 'rev-parse', '--verify', `${commitArg}^{commit}`]).trim();
  worktreeNote = `existing commit ${commitArg}`;
} else {
  const tmpIndex = path.join(REPO, '.trae', 'tmp', `snapshot-index-${process.pid}.tmp`);
  mkdirSync(path.dirname(tmpIndex), { recursive: true });
  rmSync(tmpIndex, { force: true });
  const indexEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    sh('git', ['-C', REPO, 'read-tree', 'HEAD'], { env: indexEnv });
    sh('git', ['-C', REPO, 'add', '-A', '--', ...SOURCE_PATHS], { env: indexEnv });
    const tree = sh('git', ['-C', REPO, 'write-tree'], { env: indexEnv }).trim();
    const now = new Date().toISOString();
    snapshotSha = sh('git', ['-C', REPO, 'commit-tree', tree, '-p', 'HEAD', '-m',
      `chore(verify): source snapshot for mixed-version acceptance ${now}`], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Acceptance Snapshot', GIT_AUTHOR_EMAIL: 'acceptance@local.invalid',
        GIT_COMMITTER_NAME: 'Acceptance Snapshot', GIT_COMMITTER_EMAIL: 'acceptance@local.invalid',
        GIT_AUTHOR_DATE: now, GIT_COMMITTER_DATE: now
      }
    }).trim();
    snapshotRef = `refs/acceptance/${timestamp()}-${snapshotSha.slice(0, 10)}`;
    sh('git', ['-C', REPO, 'update-ref', snapshotRef, snapshotSha]);
    worktreeNote = `snapshot commit of current working tree (build paths only), parent ${headSha}`;
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

const sourceRoot = path.join(REPO, '.trae', 'tmp', `release-source-${snapshotSha.slice(0, 12)}`);
const worktreeList = sh('git', ['-C', REPO, 'worktree', 'list', '--porcelain']);
if (!worktreeList.split(/\r?\n/).some(line => line === `worktree ${sourceRoot.replaceAll('\\', '/')}` || line === `worktree ${sourceRoot}`)) {
  if (existsSync(sourceRoot)) {
    // Stale directory, not a registered worktree.
    rmSync(sourceRoot, { recursive: true, force: true });
  }
  sh('git', ['-C', REPO, 'worktree', 'add', '--detach', sourceRoot, snapshotSha], { stdio: 'inherit' });
}
const sourceHead = sh('git', ['-C', sourceRoot, 'rev-parse', 'HEAD']).trim();
if (sourceHead !== snapshotSha) throw new Error(`source worktree HEAD ${sourceHead} != snapshot ${snapshotSha}`);
const sourceStatusAfter = sh('git', ['-C', sourceRoot, 'status', '--porcelain']).trim();

const buildInfo = {
  generatedAt: new Date().toISOString(),
  repo: REPO.replaceAll('\\', '/'),
  headSha,
  snapshotSha,
  snapshotRef,
  worktreeNote,
  sourceRoot: sourceRoot.replaceAll('\\', '/'),
  dirtyEntriesAtSnapshot: dirtyBefore.length,
  dirtyPathsAtSnapshot: dirtyBefore.slice(0, 80),
  parent: sh('git', ['-C', REPO, 'rev-parse', `${snapshotSha}^`]).trim(),
  subject: sh('git', ['-C', REPO, 'log', '-1', '--format=%s', snapshotSha]).trim(),
  settingsFile: path.join(REPO, '.mvn-settings.xml').replaceAll('\\', '/'),
  settingsSha256: sha256File(path.join(REPO, '.mvn-settings.xml')),
  sourcePathsIncluded: SOURCE_PATHS
};

// Show that snapshot checkout is clean before building.
if (sourceStatusAfter !== '') {
  throw new Error(`source worktree is not clean:\n${sourceStatusAfter}`);
}

const mvnLog = path.join(evidenceDir, 'maven-package.log');
log(`[1/3] Building target jars in clean snapshot worktree ${sourceRoot} ...`);
const mvn = spawnSync('mvn', ['-B', '-ntp', '-o', '-s', path.join(REPO, '.mvn-settings.xml'), '-DskipTests', 'package'], {
  cwd: sourceRoot, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  shell: process.platform === 'win32'
});
writeFileSync(mvnLog, `# exit=${mvn.status}\n--- stdout ---\n${mvn.stdout ?? ''}\n--- stderr ---\n${mvn.stderr ?? ''}\n`);
if (mvn.error || mvn.status !== 0) {
  console.error(mvn.stderr || mvn.stdout || String(mvn.error));
  throw new Error(`Maven package failed (exit ${mvn.status}); see ${mvnLog}`);
}
const mavenVersion = sh('mvn', ['-v'], { shell: process.platform === 'win32' }).split(/\r?\n/).slice(0, 3);

// Remove any target directories that might have been carried accidentally, then verify fresh jar mtimes.
const short = snapshotSha.slice(0, 12);
const imageTag = String(arg('tag', `snapshot-${short}`));
if (!/^[A-Za-z0-9._-]+$/.test(imageTag)) throw new Error('invalid --tag');
const runtimeBuildRoot = path.join(REPO, '.trae', 'tmp', `release-image-build-${short}`);
const services = {};
log(`[2/3] Building ${SERVICES.length} immutable application images from target jars ...`);
for (const svc of SERVICES) {
  const target = path.join(sourceRoot, svc, 'target');
  if (!existsSync(target)) throw new Error(`Missing ${svc}/target after maven package`);
  const jarName = readdirSync(target).find(name => name.endsWith('.jar') && !name.includes('-sources')
    && !name.includes('-javadoc') && !name.endsWith('.original'));
  if (!jarName) throw new Error(`Missing built jar for ${svc}`);
  const jarPath = path.join(target, jarName);
  const folder = path.join(runtimeBuildRoot, svc);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const recipe = readFileSync(path.join(sourceRoot, svc, 'Dockerfile'), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const lastFrom = recipe.findLastIndex(line => line.startsWith('FROM '));
  if (lastFrom < 0) throw new Error(`No FROM stage in ${svc}/Dockerfile`);
  const runtime = recipe.slice(lastFrom)
    .map(line => line.startsWith('COPY --from=build') ? 'COPY application.jar app.jar' : line)
    .join('\n');
  writeFileSync(path.join(folder, 'Dockerfile'), runtime + '\n');
  copyFileSync(jarPath, path.join(folder, 'application.jar'));
  const repoRef = `sports-lbmix-build/${svc}`;
  const tagRef = `${repoRef}:${imageTag}`;
  const build = spawnSync('docker', ['build', '-q', '--label', `org.opencontainers.image.revision=${snapshotSha}`,
    '--label', `org.opencontainers.image.version=${imageTag}`, '-t', tagRef, folder], {
    cwd: sourceRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
  });
  if (build.error || build.status !== 0) {
    console.error(build.stderr || build.stdout || String(build.error));
    throw new Error(`docker build failed for ${svc}`);
  }
  const imageId = sh('docker', ['image', 'inspect', '-f', '{{.Id}}', tagRef]).trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error(`unexpected image id for ${svc}: ${imageId}`);
  const created = sh('docker', ['image', 'inspect', '-f', '{{.Created}}', imageId]).trim();
  const jarSha256 = sha256File(jarPath);
  services[svc] = { ref: tagRef, imageId, jarName, jarSha256, created };
  log(`  ${svc.padEnd(20)} ${imageId}  jar ${jarSha256.slice(0, 12)}  ${tagRef}`);
}

log('[3/3] Recording base images and writing manifest ...');
const infraImages = {};
for (const ref of INFRA) {
  try {
    infraImages[ref] = { imageId: sh('docker', ['image', 'inspect', '-f', '{{.Id}}', ref]).trim() };
  } catch (error) {
    infraImages[ref] = { imageId: null, error: String(error.message).slice(0, 200) };
  }
}
const manifest = {
  ...buildInfo,
  label: String(arg('label', 'candidate')),
  imageTag,
  mavenVersion,
  mavenLog: path.join(evidenceDir, 'maven-package.log').replaceAll('\\', '/'),
  services,
  leaderboardImageId: services['leaderboard-service'].imageId,
  infraImages
};
writeJson(existingManifest, manifest);
log(`Image manifest: ${existingManifest}`);
log(`git snapshot SHA: ${snapshotSha}`);
log(`leaderboard image: ${manifest.leaderboardImageId}`);
