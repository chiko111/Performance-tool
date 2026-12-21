// Monorepo awareness: finds the workspace root above a package, the package manager in use, and resolves
// tools and modules from the package folder first and the workspace root second (pnpm and hoisted
// installs keep them at the root).
//
//   node lib/workspace.mjs root --repo <dir>          workspace root (the dir itself when there is none)
//   node lib/workspace.mjs manager --repo <dir>       pnpm | yarn | npm | bun
//   node lib/workspace.mjs install --repo <dir>       the install command for the package manager
//   node lib/workspace.mjs resolve --repo <dir> <p>   absolute path of node_modules/<p>, empty when missing
//   node lib/workspace.mjs ready --repo <dir>         exit 0 when dependencies are installed
//   node lib/workspace.mjs packages --repo <dir>      JSON list of the workspace packages
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'turbo.json', 'nx.json', 'lerna.json', 'rush.json'];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function hasWorkspaces(dir) {
  const pkg = readJson(path.join(dir, 'package.json'));
  if (!pkg) return false;
  return Array.isArray(pkg.workspaces) ? pkg.workspaces.length > 0 : Boolean(pkg.workspaces && pkg.workspaces.packages);
}

function isWorkspaceRoot(dir) {
  return WORKSPACE_MARKERS.some(marker => fs.existsSync(path.join(dir, marker))) || hasWorkspaces(dir);
}

export function findWorkspaceRoot(repo) {
  const start = path.resolve(repo);
  let dir = path.dirname(start);
  while (true) {
    if (isWorkspaceRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

export function detectPackageManager(repo) {
  const root = findWorkspaceRoot(repo);
  for (const dir of new Set([path.resolve(repo), root])) {
    const declared = readJson(path.join(dir, 'package.json'))?.packageManager;
    if (typeof declared === 'string') {
      const name = declared.split('@')[0];
      if (['pnpm', 'yarn', 'npm', 'bun'].includes(name)) return name;
    }
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) || fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
    if (fs.existsSync(path.join(dir, 'bun.lockb')) || fs.existsSync(path.join(dir, 'bun.lock'))) return 'bun';
    if (fs.existsSync(path.join(dir, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

export function installCommand(repo) {
  const manager = detectPackageManager(repo);
  return { command: manager, args: ['install'], cwd: findWorkspaceRoot(repo) };
}

export function moduleSearchRoots(repo) {
  const start = path.resolve(repo);
  const roots = [];
  let dir = start;
  const top = findWorkspaceRoot(start);
  while (true) {
    roots.push(dir);
    if (dir === top) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

export function resolveModulePath(repo, request) {
  for (const root of moduleSearchRoots(repo)) {
    const candidate = path.join(root, 'node_modules', request);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function nodeModulesDirs(repo) {
  return moduleSearchRoots(repo)
    .map(root => path.join(root, 'node_modules'))
    .filter(dir => fs.existsSync(dir));
}

export function dependenciesInstalled(repo) {
  return nodeModulesDirs(repo).length > 0;
}

function globToDirs(root, pattern) {
  const clean = pattern.replace(/^\.\//, '').replace(/\/$/, '');
  if (clean.startsWith('!')) return [];
  const parts = clean.split('/');
  let current = [root];
  for (const part of parts) {
    const next = [];
    for (const dir of current) {
      if (part === '*' || part === '**') {
        try {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) next.push(path.join(dir, entry.name));
          }
        } catch {
          continue;
        }
      } else {
        next.push(path.join(dir, part));
      }
    }
    current = next;
  }
  return current.filter(dir => fs.existsSync(path.join(dir, 'package.json')));
}

function workspacePatterns(root) {
  const patterns = [];
  const pnpmFile = path.join(root, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmFile)) {
    let inPackages = false;
    for (const line of fs.readFileSync(pnpmFile, 'utf8').split('\n')) {
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        const item = line.match(/^\s*-\s*['"]?([^'"#]+?)['"]?\s*(#.*)?$/);
        if (item) patterns.push(item[1]);
        else if (/^\S/.test(line)) inPackages = false;
      }
    }
  }
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg?.workspaces) patterns.push(...(Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces.packages || []));
  return patterns;
}

export function workspacePackages(repo) {
  const root = findWorkspaceRoot(repo);
  const seen = new Map();
  for (const pattern of workspacePatterns(root)) {
    for (const dir of globToDirs(root, pattern)) {
      const pkg = readJson(path.join(dir, 'package.json'));
      if (pkg && !seen.has(dir)) seen.set(dir, { name: pkg.name || path.basename(dir), dir, relative: path.relative(root, dir) });
    }
  }
  return [...seen.values()];
}

const WORKSPACE_SPEC = /^(workspace:|file:|link:|portal:)/;

export function workspaceDependencyDirs(repo) {
  const pkg = readJson(path.join(path.resolve(repo), 'package.json'));
  if (!pkg) return [];
  const wanted = { ...pkg.dependencies, ...pkg.devDependencies };
  const byName = new Map(workspacePackages(repo).map(item => [item.name, item]));
  const result = [];
  const visited = new Set();
  const visit = name => {
    if (visited.has(name)) return;
    visited.add(name);
    const found = byName.get(name);
    if (!found) return;
    result.push(found);
    const inner = readJson(path.join(found.dir, 'package.json'));
    for (const [dependency, spec] of Object.entries({ ...inner?.dependencies, ...inner?.peerDependencies })) {
      if (WORKSPACE_SPEC.test(String(spec)) || byName.has(dependency)) visit(dependency);
    }
  };
  for (const [name, spec] of Object.entries(wanted)) {
    if (WORKSPACE_SPEC.test(String(spec)) || byName.has(name)) visit(name);
  }
  return result;
}

function parseRepoArg(args) {
  const index = args.indexOf('--repo');
  return path.resolve(index >= 0 ? args[index + 1] : process.cwd());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const repo = parseRepoArg(rest);
  const extra = rest.filter((value, index) => value !== '--repo' && rest[index - 1] !== '--repo');
  switch (command) {
    case 'root':
      console.log(findWorkspaceRoot(repo));
      break;
    case 'manager':
      console.log(detectPackageManager(repo));
      break;
    case 'install': {
      const { command: bin, args, cwd } = installCommand(repo);
      console.log(`cd ${JSON.stringify(cwd)} && ${bin} ${args.join(' ')}`);
      break;
    }
    case 'resolve': {
      const found = resolveModulePath(repo, extra[0] || '');
      if (found) console.log(found);
      break;
    }
    case 'ready':
      process.exit(dependenciesInstalled(repo) ? 0 : 1);
      break;
    case 'packages':
      console.log(JSON.stringify(workspacePackages(repo), null, 2));
      break;
    default:
      console.error('usage: workspace.mjs root|manager|install|resolve|ready|packages --repo <dir> [module-path]');
      process.exit(2);
  }
}
