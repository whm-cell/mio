import { readFile, realpath } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { beneath } from './inventory.ts';
import type { HarnessConfig } from './inventory.ts';
import {
  allowsCapability,
  allowsPackageAdapter,
  directBuiltinAccess,
  directProcessObject,
  restrictedCapability,
} from './source-boundaries.ts';
import {
  inspectProjects,
  projectForFile,
  projectForSource,
  projectForTarget,
} from './source-projects.ts';

const httpPrimitiveDependencies: Record<
  string,
  {
    builtins: readonly string[];
    local: readonly string[];
    foundation: readonly string[];
    diagnostic: string;
    description: string;
  }
> = {
  'src/http-request.ts': {
    builtins: ['node:http'],
    local: [],
    foundation: ['@mio/foundation/errors', '@mio/foundation/http-status'],
    diagnostic: 'HTTP_REQUEST_DEPENDENCY',
    description: 'Node HTTP',
  },
  'src/http-response.ts': {
    builtins: ['node:http'],
    local: ['src/contracts.ts'],
    foundation: ['@mio/foundation/identifiers'],
    diagnostic: 'HTTP_RESPONSE_DEPENDENCY',
    description: 'Node HTTP, foundation identifiers and contracts',
  },
};

const manifestMaps = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'engines',
] as const;
type DependencyManifest = Partial<Record<(typeof manifestMaps)[number], Record<string, string>>>;

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDshPackage(name: string | undefined): name is string {
  return name?.startsWith('@deepseek-ai/') === true || name === '@earendil-works/pi-ai';
}

const exactVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i;

async function checkDshManifests(root: string, files: readonly string[], harness: HarnessConfig) {
  const readManifest = async (path: string): Promise<DependencyManifest> => {
    const manifest: unknown = JSON.parse(await readFile(join(root, path), 'utf8'));
    if (!isJsonRecord(manifest)) throw new Error(`DSH_MANIFEST ${path}: expected a JSON object`);
    for (const key of manifestMaps) {
      if (!Object.hasOwn(manifest, key)) continue;
      const map = manifest[key];
      if (!isJsonRecord(map) || Object.values(map).some((value) => typeof value !== 'string'))
        throw new Error(`DSH_MANIFEST ${path}: ${key} must be an object with string values`);
    }
    return manifest as DependencyManifest;
  };
  const errors: string[] = [];
  const plugin = files.includes('package.json') ? await readManifest('package.json') : {};
  for (const name of Object.keys(plugin.dependencies ?? {}).filter(isDshPackage)) {
    errors.push(
      `DSH_PRODUCTION_DEPENDENCY package.json: dependencies must exclude ${name}, which the DSH host supplies`,
    );
  }
  const workerPath = 'compute/package.json';
  if (files.includes(workerPath)) {
    const worker = await readManifest(workerPath);
    for (const section of ['dependencies', 'peerDependencies'] as const) {
      for (const name of Object.keys(worker[section] ?? {}).filter(isDshPackage)) {
        errors.push(`DSH_WORKER_DEPENDENCY ${workerPath}: ${section} must exclude ${name}`);
      }
    }
  }

  const servicePath = 'deploy/service-a/package.json';
  if (files.includes(servicePath)) {
    const service = await readManifest(servicePath);
    if (
      plugin.engines?.dsh === undefined ||
      Object.keys(service.dependencies ?? {}).length !== 2 ||
      service.dependencies?.['@deepseek-ai/dsh'] !== plugin.engines.dsh ||
      service.dependencies?.['@mio/plugin'] !== 'workspace:*'
    )
      errors.push(
        `DSH_SERVICE_DEPENDENCIES ${servicePath}: dependencies must be @deepseek-ai/dsh at the root engines.dsh version and @mio/plugin at workspace:*`,
      );
    for (const section of [
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ] as const) {
      if (Object.hasOwn(service, section))
        errors.push(`DSH_SERVICE_DEPENDENCIES ${servicePath}: do not declare ${section}`);
    }
  } else if (harness.configurationFiles.includes(servicePath)) {
    errors.push(`DSH_SERVICE_DEPENDENCIES ${servicePath}: registered manifest is missing`);
  }
  return { plugin, errors };
}

function builtinLoaderName(node: ts.Node): boolean {
  return (
    (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'getBuiltinModule'
  );
}

async function checkPromptsDependency(
  file: string,
  specifier: string,
  actualRoot: string,
  resolved: ts.ResolvedModuleWithFailedLookupLocations['resolvedModule'],
  ownedTarget: Awaited<ReturnType<typeof projectForTarget>>,
): Promise<string | undefined> {
  const actualTarget =
    resolved &&
    relative(actualRoot, await realpath(resolved.resolvedFileName)).replaceAll('\\', '/');
  const foundationEntry =
    specifier.startsWith('@mio/foundation/') &&
    ownedTarget?.project.packageName === '@mio/foundation' &&
    ownedTarget.project.declaration.kind === 'library' &&
    ownedTarget.project.publicEntryTargets
      .get('.' + specifier.slice('@mio/foundation'.length))
      ?.has(ownedTarget.path);
  if (
    (!resolved && isBuiltin(specifier) && !restrictedCapability(specifier)) ||
    (actualTarget &&
      (beneath(actualTarget, 'src/prompts') || actualTarget === 'src/providers/contracts.ts')) ||
    foundationEntry
  )
    return undefined;
  return `PROMPTS_DEPENDENCY ${file}: ${specifier} is outside Node builtins, foundation public entries and prompt contracts`;
}

// Aliases can lack packageId; file symlinks can retain a different packageId.
async function owningPackageName(file: string): Promise<string | undefined> {
  let directory = dirname(await realpath(file));
  for (;;) {
    // Anonymous format metadata inherits ownership, but dependencies do not inherit their host's.
    if (basename(directory) === 'node_modules') return undefined;
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as {
        name?: unknown;
      };
      if (typeof manifest.name === 'string' && manifest.name.length > 0) return manifest.name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** TypeScript syntax and module resolution, including type-only exports and literal dynamic imports. */
export async function checkSource(root: string, files: readonly string[], harness: HarnessConfig) {
  const { plugin, errors } = await checkDshManifests(root, files, harness);
  const metrics: string[] = [];
  const graph = new Map<string, string[]>();
  const dshImports = new Map<string, string>();
  const actualRoot = await realpath(root);
  const checked = await inspectProjects(root, files, harness);
  errors.push(...checked.errors);
  const libraryOutputs = new Map<string, string>();
  for (const project of checked.projects) {
    if (project.declaration.kind !== 'library' || !project.output) continue;
    try {
      libraryOutputs.set(project.id, await realpath(resolve(root, project.output)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const membership = new Map<ts.ParsedCommandLine, Set<string>>();
  const targetOwners = new Map<string, ReturnType<typeof projectForTarget>>();
  const packageOwners = new Map<string, ReturnType<typeof owningPackageName>>();
  const includes = (config: ts.ParsedCommandLine, file: string) => {
    let set = membership.get(config);
    if (!set) {
      set = new Set(config.fileNames.map((path) => resolve(path)));
      membership.set(config, set);
    }
    return set.has(resolve(root, file));
  };

  const roleOf = (path: string) =>
    Object.entries(harness.sourceRoots).find(([base]) => beneath(path, base))?.[1];
  for (const [base, role] of Object.entries(harness.sourceRoots)) {
    if (role === 'development' && !Array.isArray(harness.developmentDependencies?.[base]))
      errors.push(`DEVELOPMENT_RULE_MISSING ${base}: declare allowed development dependencies`);
  }
  for (const file of files.filter((path) => roleOf(path) !== undefined && path.endsWith('.ts'))) {
    const production = roleOf(file) === 'production';
    const httpPrimitive = production ? httpPrimitiveDependencies[file] : undefined;
    const project = production
      ? projectForSource(file, checked.projects)
      : projectForFile(file, checked.projects);
    const parsed = project?.typecheck ?? checked.rootTypecheck;
    const build = project?.build ?? checked.rootBuild;
    const developmentRoot = Object.keys(harness.sourceRoots).find(
      (base) => beneath(file, base) && harness.sourceRoots[base] === 'development',
    );
    if (!includes(parsed, file)) {
      errors.push(
        `SOURCE_NOT_TYPECHECKED ${file}: include it in its project's typecheck configuration`,
      );
    }
    const buildRelative =
      build.options.rootDir &&
      relative(build.options.rootDir, resolve(root, file)).replaceAll('\\', '/');
    if (
      production &&
      (!includes(build, file) ||
        (buildRelative && (buildRelative.startsWith('../') || isAbsolute(buildRelative))))
    ) {
      errors.push(`SOURCE_NOT_BUILT ${file}: include it in its project's build configuration`);
    }
    if (production && project)
      for (const other of checked.projects) {
        if (other.id === project.id) continue;
        if (includes(other.typecheck, file))
          errors.push(`PROJECT_TYPECHECK_FOREIGN ${other.id}: ${file} belongs to ${project.id}`);
        if (includes(other.build, file))
          errors.push(`PROJECT_BUILD_FOREIGN ${other.id}: ${file} belongs to ${project.id}`);
      }
    const text = await readFile(join(root, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    source.impliedNodeFormat = ts.getImpliedNodeFormatForFile(
      join(root, file),
      undefined,
      ts.sys,
      parsed.options,
    );
    const imports: { specifier: string; mode: ts.ResolutionMode }[] = [];
    let functions = 0;
    let longestFunction = 0;
    let deepestBlock = 0;
    let branches = 0;
    const visit = (node: ts.Node, depth = 0): void => {
      const nextDepth = depth + (ts.isBlock(node) ? 1 : 0);
      deepestBlock = Math.max(deepestBlock, nextDepth);
      if (ts.isFunctionLike(node) && 'body' in node && node.body) {
        functions++;
        const start = source.getLineAndCharacterOfPosition(node.getStart()).line;
        const end = source.getLineAndCharacterOfPosition(node.end).line;
        longestFunction = Math.max(longestFunction, end - start + 1);
      }
      if (
        ts.isIfStatement(node) ||
        ts.isConditionalExpression(node) ||
        ts.isCaseClause(node) ||
        ts.isCatchClause(node) ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node)
      )
        branches++;
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        imports.push({
          specifier: node.moduleSpecifier.text,
          mode: ts.getModeForUsageLocation(source, node.moduleSpecifier, parsed.options),
        });
      if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      )
        imports.push({
          specifier: node.argument.literal.text,
          mode: ts.getModeForUsageLocation(source, node.argument.literal, parsed.options),
        });
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        imports.push({
          specifier: node.moduleReference.expression.text,
          mode: ts.ModuleKind.CommonJS,
        });
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg))
          imports.push({
            specifier: arg.text,
            mode:
              node.expression.kind === ts.SyntaxKind.ImportKeyword
                ? ts.getModeForUsageLocation(source, arg, parsed.options)
                : ts.ModuleKind.CommonJS,
          });
        else if (production || developmentRoot)
          errors.push(`DYNAMIC_IMPORT ${file}: checked module target must be explicit`);
      }
      if (production && directBuiltinAccess(node)) {
        if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
          const arg = node.parent.arguments[0];
          if (arg && ts.isStringLiteralLike(arg))
            imports.push({ specifier: arg.text, mode: undefined });
          else
            errors.push(
              `DYNAMIC_BUILTIN ${file}: process.getBuiltinModule target must be explicit`,
            );
        } else errors.push(`DYNAMIC_BUILTIN ${file}: process.getBuiltinModule cannot be detached`);
      }
      if (
        project?.declaration.kind === 'library' &&
        ((ts.isVariableDeclaration(node) &&
          ts.isObjectBindingPattern(node.name) &&
          !!node.initializer &&
          directProcessObject(node.initializer) &&
          node.name.elements.some(
            (element) =>
              !!element.dotDotDotToken || builtinLoaderName(element.propertyName ?? element.name),
          )) ||
          (ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isObjectLiteralExpression(node.left) &&
            directProcessObject(node.right) &&
            node.left.properties.some(
              (element) =>
                ts.isSpreadAssignment(element) ||
                ((ts.isPropertyAssignment(element) || ts.isShorthandPropertyAssignment(element)) &&
                  builtinLoaderName(element.name)),
            )))
      )
        errors.push(`DYNAMIC_BUILTIN ${file}: library cannot destructure the builtin loader`);
      ts.forEachChild(node, (child) => visit(child, nextDepth));
    };
    visit(source);
    const edges: string[] = [];
    const resolutions = imports.flatMap(({ specifier, mode }) => {
      const variants = (production ? [parsed, build] : [parsed]).map(
        (config) =>
          ts.resolveModuleName(
            specifier,
            join(root, file),
            config.options,
            ts.sys,
            undefined,
            undefined,
            mode,
          ).resolvedModule,
      );
      const seenVariants = new Set<string>();
      return variants
        .filter((resolved) => {
          const key = JSON.stringify([
            resolved?.resolvedFileName,
            resolved?.packageId?.name,
            resolved?.isExternalLibraryImport,
          ]);
          if (seenVariants.has(key)) return false;
          seenVariants.add(key);
          return true;
        })
        .map((resolved) => ({ specifier, resolved }));
    });
    for (const { specifier, resolved } of resolutions) {
      const target = resolved && relative(root, resolved.resolvedFileName).replaceAll('\\', '/');
      if (
        (!specifier.startsWith('.') &&
          (specifier.includes('/src/') || specifier.includes('/lib/'))) ||
        isAbsolute(specifier)
      ) {
        errors.push(`PUBLIC_IMPORT ${file}: ${specifier}`);
      }
      let packageOwner = resolved && packageOwners.get(resolved.resolvedFileName);
      if (resolved && !packageOwner) {
        packageOwner = owningPackageName(resolved.resolvedFileName);
        packageOwners.set(resolved.resolvedFileName, packageOwner);
      }
      const packageName = await packageOwner;
      const ownerKey =
        resolved &&
        JSON.stringify([resolved.resolvedFileName, resolved.packageId?.name, packageName]);
      if (ownerKey && resolved && checked.projects.length && !targetOwners.has(ownerKey))
        targetOwners.set(
          ownerKey,
          projectForTarget(
            root,
            resolved.resolvedFileName,
            [resolved.packageId?.name, packageName],
            checked.projects,
          ),
        );
      const ownedTarget = ownerKey ? await targetOwners.get(ownerKey) : undefined;
      if (developmentRoot) {
        const localTarget =
          ownedTarget?.path ?? (!resolved?.isExternalLibraryImport ? target : undefined);
        if (localTarget) {
          const allowed = harness.developmentDependencies?.[developmentRoot] ?? [];
          if (!allowed.some((base) => beneath(localTarget, base)))
            errors.push(
              `DEVELOPMENT_DEPENDENCY ${file}: ${localTarget} is outside ${developmentRoot}'s allowed dependencies`,
            );
          else edges.push(localTarget);
        }
        if (specifier.startsWith('.') && (!target || !resolve(root, target).startsWith(`${root}/`)))
          errors.push(`IMPORT_UNRESOLVED ${file}: ${specifier}`);
      }
      const redisPackage = [
        specifier === 'redis' || specifier.startsWith('redis/')
          ? 'redis'
          : specifier.split('/').slice(0, 2).join('/'),
        resolved?.packageId?.name,
        packageName,
      ].some((name) => name === 'redis' || name?.startsWith('@redis/'));
      if ((production || developmentRoot) && redisPackage && file !== 'src/integrations/redis.ts')
        errors.push(`REDIS_ADAPTER ${file}: Redis packages belong in src/integrations/redis.ts`);
      const cosPackage = [specifier.split('/')[0], resolved?.packageId?.name, packageName].some(
        (name) => name === 'cos-nodejs-sdk-v5',
      );
      if (
        (production || developmentRoot) &&
        cosPackage &&
        file !== 'src/integrations/cos.ts' &&
        file !== 'scripts/service/legacy-migration/cos.ts' &&
        !allowsPackageAdapter(project, file, 'cos-nodejs-sdk-v5')
      )
        errors.push(`COS_ADAPTER ${file}: COS package belongs in a reviewed adapter`);
      const amqpPackage = [specifier.split('/')[0], resolved?.packageId?.name, packageName].some(
        (name) => name === 'amqplib' || name === '@types/amqplib',
      );
      if (
        (production || developmentRoot) &&
        amqpPackage &&
        !allowsPackageAdapter(project, file, 'amqplib')
      )
        errors.push(`AMQP_ADAPTER ${file}: AMQP package belongs in a reviewed adapter`);
      const smsPackage = [specifier.split('/')[0], resolved?.packageId?.name, packageName].some(
        (name) => name === 'tencentcloud-sdk-nodejs-sms',
      );
      if (
        (production || developmentRoot) &&
        smsPackage &&
        !allowsPackageAdapter(project, file, 'tencentcloud-sdk-nodejs-sms')
      )
        errors.push(`SMS_ADAPTER ${file}: SMS package belongs in the reviewed adapter`);
      if (
        (production || developmentRoot) &&
        !resolved &&
        checked.projects.some(
          (owner) =>
            specifier === owner.packageName || specifier.startsWith(`${owner.packageName}/`),
        )
      )
        errors.push(`PROJECT_IMPORT_UNRESOLVED ${file}: ${specifier}`);
      if (!production) continue;
      const canonicalLibrary = checked.projects.find(
        (owner) =>
          owner.declaration.kind === 'library' &&
          (specifier === owner.packageName || specifier.startsWith(`${owner.packageName}/`)),
      );
      if (beneath(file, 'src/prompts')) {
        const promptError = await checkPromptsDependency(
          file,
          specifier,
          actualRoot,
          resolved,
          ownedTarget,
        );
        if (promptError) errors.push(promptError);
      }
      if (canonicalLibrary && resolved) {
        const entry =
          specifier === canonicalLibrary.packageName
            ? '.'
            : `.${specifier.slice(canonicalLibrary.packageName.length)}`;
        if (
          ownedTarget?.project.id !== canonicalLibrary.id ||
          !canonicalLibrary.publicEntryTargets.get(entry)?.has(ownedTarget.path)
        )
          errors.push(
            `LIBRARY_ENTRY_MISMATCH ${file}: ${specifier} resolves outside its registered entry`,
          );
      }
      const libraryOutput = project && libraryOutputs.get(project.id);
      if (libraryOutput && resolved) {
        const actual = await realpath(resolved.resolvedFileName);
        const fromOutput = relative(libraryOutput, actual);
        if (
          fromOutput === '' ||
          (fromOutput !== '..' && !fromOutput.startsWith(`..${sep}`) && !isAbsolute(fromOutput))
        )
          errors.push(
            `LIBRARY_BUILD_OUTPUT ${file}: ${specifier} depends on its own generated output`,
          );
      }
      if (
        httpPrimitive &&
        !(
          (!resolved && httpPrimitive.builtins.includes(specifier)) ||
          (target && !resolved?.isExternalLibraryImport && httpPrimitive.local.includes(target)) ||
          (httpPrimitive.foundation.includes(specifier) &&
            ownedTarget?.project.packageName === '@mio/foundation' &&
            ownedTarget.project.publicEntryTargets
              .get(`.${specifier.slice(ownedTarget.project.packageName.length)}`)
              ?.has(ownedTarget.path))
        )
      )
        errors.push(
          `${httpPrimitive.diagnostic} ${file}: ${specifier} is outside ${httpPrimitive.description}`,
        );
      if (
        file === 'src/integrations/redis.ts' &&
        target &&
        !resolved?.isExternalLibraryImport &&
        target !== 'src/contracts.ts'
      )
        errors.push(
          `REDIS_DIRECTION ${file}: public Redis must not depend on consumers or tooling`,
        );
      const authPackage = [specifier.split('/')[0], resolved?.packageId?.name, packageName].some(
        (name) => name === 'better-auth' || name?.startsWith('@better-auth/'),
      );
      const databasePackage = [
        specifier.split('/')[0],
        resolved?.packageId?.name,
        packageName,
      ].some((name) => name === 'pg' || name === '@types/pg');
      const businessDatabase = [
        'src/account-deletion/schema.ts',
        'src/account-deletion/store.ts',
        'src/account-deletion/domain-schema.ts',
        'src/account-deletion/domain-store.ts',
        'src/compute/deleted-results.ts',
        'src/assets/gc-schema.ts',
        'src/assets/gc.ts',
        'src/assets/account-deletion.ts',
        'src/providers/account-deletion.ts',
        'src/generations/account-deletion.ts',
        'src/materials/account-deletion.ts',
        'src/notifications/account-deletion.ts',
        'src/compute/account-deletion.ts',
        'src/conversations/store.ts',
        'src/conversations/schema.ts',
        'src/providers/store.ts',
        'src/providers/schema.ts',
        'src/custom-providers/storage/defaults.ts',
        'src/custom-providers/storage/index.ts',
        'src/custom-providers/storage/models.ts',
        'src/custom-providers/storage/policy.ts',
        'src/custom-providers/storage/schema.ts',
        'src/materials/store.ts',
        'src/materials/video-references.ts',
        'src/materials/schema.ts',
        'src/materials/auth-store.ts',
        'src/materials/auth-schema.ts',
        'src/assets/store.ts',
        'src/assets/schema.ts',
        'src/assets/storage-schema.ts',
        'src/assets/storage-store.ts',
        'src/creation-sessions/schema.ts',
        'src/creation-sessions/store.ts',
        'src/asset-library/schema.ts',
        'src/asset-library/store.ts',
        'src/asset-library/history-store.ts',
        'src/asset-library/history.ts',
        'src/asset-library/references.ts',
        'src/asset-library/project-files.ts',
        'src/drama/schema.ts',
        'src/drama/store.ts',
        'src/drama/database.ts',
        'src/drama/copies.ts',
        'src/drama/import-storyboard.ts',
        'src/drama/script-sources.ts',
        'src/drama/storyboard-store.ts',
        'src/drama/storyboard-editor.ts',
        'src/drama/storyboard-persistence.ts',
        'src/drama/storyboard-references.ts',
        'src/drama/storyboard-copy.ts',
        'src/drama/storyboard-task-contracts.ts',
        'src/drama/storyboard-tasks.ts',
        'src/drama/media-task-lock.ts',
        'src/drama/shot-media.ts',
        'src/drama/shot-media-plan.ts',
        'src/drama/shot-media-results.ts',
        'src/drama/shot-media-edits.ts',
        'src/drama/shot-video-plan.ts',
        'src/drama/shot-video-results.ts',
        'src/drama/shot-videos.ts',
        'src/drama/composition-media-plan.ts',
        'src/drama/composition-media-runner.ts',
        'src/drama/composition-schema.ts',
        'src/drama/composition-store.ts',
        'src/drama/jianying-export-source.ts',
        'src/drama/jianying-exports.ts',
        'src/drama/projects.ts',
        'src/drama/references.ts',
        'src/drama/script-workspace.ts',
        'src/drama/script-publish.ts',
        'src/drama/tasks.ts',
        'src/drama/subjects.ts',
        'src/drama/subject-media.ts',
        'src/drama/subject-tasks.ts',
        'src/drama/subject-images.ts',
        'src/drama/subject-copy.ts',
        'src/personal-library/schema.ts',
        'src/personal-library/store.ts',
        'src/personal-library/listing.ts',
        'src/personal-library/tree.ts',
        'src/personal-library/operations.ts',
        'src/personal-library/saves.ts',
        'src/personal-library/upload-store.ts',
        'src/canvas/schema.ts',
        'src/canvas/store.ts',
        'src/canvas/project-store.ts',
        'src/canvas/operations.ts',
        'src/canvas/copy-store.ts',
        'src/canvas/result-holders.ts',
        'src/canvas/granted-assets.ts',
        'src/canvas/share-view.ts',
        'src/canvas/share-import.ts',
        'src/canvas/import-project.ts',
        'src/canvas/document-store.ts',
        'src/canvas/media-bindings.ts',
        'src/canvas/results.ts',
        'src/canvas/prepare-execution.ts',
        'src/canvas/prepare-media.ts',
        'src/canvas/media-recovery.ts',
        'src/canvas/media-topology.ts',
        'src/canvas/execution-store.ts',
        'src/canvas/clip-export-store.ts',
        'src/canvas/text-state.ts',
        'src/canvas/account-deletion.ts',
        'src/compute/transcode/store.ts',
        'src/compute/observability/store.ts',
        'src/compute/observability/control.ts',
        'src/compute/observability/queries.ts',
        'src/compute/observability/schema.ts',
        'src/compute/schema.ts',
        'src/compute/media/schema.ts',
        'src/compute/media/store.ts',
        'src/compute/database.ts',
        'src/compute/capacity.ts',
        'src/generations/image/store.ts',
        'src/generations/schema.ts',
        'src/generations/transaction.ts',
        'src/generations/video/store.ts',
        'src/generations/video/execution-store.ts',
        'src/admin/store.ts',
        'src/admin/storage-store.ts',
        'src/admin/schema.ts',
        'src/notifications/store.ts',
        'src/notifications/schema.ts',
        'src/notifications/creation-store.ts',
        'src/notifications/creation-schema.ts',
        'src/audio/jobs/schema.ts',
        'src/admin/creation-logs.ts',
      ].includes(file);
      if (
        ((authPackage || specifier.startsWith('@better-auth/')) && !beneath(file, 'src/auth')) ||
        (databasePackage && !beneath(file, 'src/auth') && !businessDatabase)
      )
        errors.push(
          `AUTH_ADAPTER ${file}: authentication belongs in src/auth; PostgreSQL also permits reviewed business store/schema adapters`,
        );
      const dshPackages = [
        specifier.split('/', 2).join('/'),
        resolved?.packageId?.name,
        packageName,
      ].filter(isDshPackage);
      if (dshPackages.length > 0) {
        if (file !== 'src/plugin.ts' && !beneath(file, 'src/dsh'))
          errors.push(`DSH_BOUNDARY ${file}: framework access belongs in src/plugin.ts or src/dsh`);
        if (beneath(file, 'src'))
          for (const name of dshPackages) {
            if (!dshImports.has(name)) dshImports.set(name, file);
          }
      }
      const capability = restrictedCapability(specifier);
      if (capability && !allowsCapability(project, file, capability)) {
        errors.push(`RUNTIME_CAPABILITY ${file}: ${specifier} needs an explicit reviewed boundary`);
      }
      const publicContract =
        (ownedTarget?.project.declaration.kind === 'contract' ||
          ownedTarget?.project.declaration.kind === 'library') &&
        ownedTarget.project.publicTargets.has(ownedTarget.path);
      const allowedContract = project?.declaration.kind === 'service' && publicContract;
      if (project && ownedTarget && project.id !== ownedTarget.project.id && !allowedContract)
        errors.push(
          `PROJECT_DEPENDENCY ${file}: ${specifier} crosses into ${ownedTarget.project.id} private code`,
        );
      if (
        project?.declaration.kind === 'library' &&
        ownedTarget?.project.id !== project.id &&
        !(!resolved && ['node:crypto', 'node:perf_hooks'].includes(specifier))
      )
        errors.push(`LIBRARY_DEPENDENCY ${file}: ${specifier} is outside the library boundary`);
      const localTarget = ownedTarget?.path ?? target;
      if (localTarget && (!resolved?.isExternalLibraryImport || ownedTarget)) {
        if (roleOf(localTarget) !== 'production' && !publicContract)
          errors.push(`RUNTIME_DEPENDENCY ${file}: ${localTarget}`);
        else {
          edges.push(localTarget);
          if (
            (beneath(file, 'src/providers') ||
              beneath(file, 'src/conversations') ||
              beneath(file, 'src/materials') ||
              beneath(file, 'src/admin')) &&
            beneath(localTarget, 'src/dsh')
          )
            errors.push(`DSH_BOUNDARY ${file}: business modules must not import src/dsh`);
          if (
            (localTarget === 'src/plugin.ts' &&
              file !== localTarget &&
              file !== 'src/profile.ts') ||
            (localTarget === 'src/profile.ts' && file !== localTarget)
          )
            errors.push(`ADAPTER_DIRECTION ${file}: ${localTarget}`);
          if (file === 'src/contracts.ts')
            errors.push(`CONTRACT_DIRECTION ${file}: contracts must be runtime-independent`);
        }
      }
      if (specifier.startsWith('.') && (!target || !resolve(root, target).startsWith(`${root}/`))) {
        errors.push(`IMPORT_UNRESOLVED ${file}: ${specifier}`);
      }
    }
    graph.set(file, edges);
    metrics.push(
      `${file}: lines=${text.split('\n').length}, functions=${functions}, longestFunction=${longestFunction}, blockDepth=${deepestBlock}, decisionNodes=${branches}`,
    );
  }
  const seen = new Set<string>();
  const active = new Set<string>();
  const visit = (file: string): void => {
    if (active.has(file)) {
      errors.push(`IMPORT_CYCLE ${file}`);
      return;
    }
    if (seen.has(file)) return;
    active.add(file);
    for (const target of graph.get(file) ?? []) visit(target);
    active.delete(file);
    seen.add(file);
  };
  for (const file of graph.keys()) visit(file);
  for (const [name, file] of dshImports) {
    const peerVersion = plugin.peerDependencies?.[name];
    if (
      peerVersion === undefined ||
      !exactVersion.test(peerVersion) ||
      plugin.devDependencies?.[name] !== peerVersion
    )
      errors.push(
        `DSH_PEER_PIN package.json: ${name} imported by ${file} requires matching exact peerDependencies and devDependencies versions`,
      );
  }
  return { errors, metrics };
}
