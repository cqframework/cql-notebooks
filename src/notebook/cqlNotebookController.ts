import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CompanionClient } from '../evaluator/companionClient';
import { planIncrementalExecution } from '../evaluator/incrementalPlan';
import { EvaluateResponse } from '../evaluator/protocol';
import { findJava, JavaRequirementError } from '../java/javaEnvironment';
import { DataContext, resolveDataContext } from '../ig/dataContext';
import { CqlDebugTarget } from '../debug/cqlDebugTarget';
import { CqlLanguageClient } from '../languageServer/cqlLanguageClient';
import { JarReadiness, JarResolutionError } from '../languageServer/jarProbe';
import { JarReadinessManager } from '../languageServer/jarReadiness';
import { resolveLanguageServerJar } from '../languageServer/lsLocator';
import { ExecuteCqlRequest, ExecuteCqlResponse } from '../languageServer/protocol';
import { logger } from '../util/logger';
import {
  assembleNotebook,
  findCellOrderViolations,
  readCellRole,
  readCqlMetadata,
} from './notebookAssembler';
import { createCellStatusStore, CellStatusStore, DefineValue } from './cellStatusStore';
import { indexDefines, mapExecutionResult } from './resultMapper';
import {
  CqlNotebookMetadata,
  FhirVersion,
  MappedOutput,
  NotebookAssembly,
  NotebookCellInput,
} from './notebookTypes';
import { NOTEBOOK_TYPE } from './cqlNotebookSerializer';

const CONTROLLER_ID = 'cql-notebook-kernel';
const CONTROLLER_LABEL = 'CQL';
const GENERATED_DIRECTORY = '.cql-notebook';

interface CellRun {
  cell: vscode.NotebookCell;
  execution: vscode.NotebookCellExecution;
}

/** Everything a run or debug launch needs from one assembled notebook. */
interface AssembledNotebook {
  assembly: NotebookAssembly;
  directory: vscode.Uri;
  libraryFile: vscode.Uri;
  sessionId: string;
  metadata: CqlNotebookMetadata;
  fhirVersion: FhirVersion;
}

/** One evaluation, plus which defines were computed vs served from the cache. */
interface EvaluationOutcome {
  response: ExecuteCqlResponse;
  evaluated: string[];
  reused: string[];
  source: 'companion' | 'languageServer';
}

/**
 * Executes a notebook as a single synthetic CQL library.
 *
 * All code cells are concatenated and written to a disposable `.cql-notebook/` directory.
 * Evaluation uses the companion evaluator for a suffix of defines (the run cell and later cells),
 * falling back to the language server's whole-library `executeCql` command. See ADRs 0003, 0007,
 * and 0009.
 */
export class CqlNotebookController implements vscode.Disposable {
  private readonly controller: vscode.NotebookController;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly activeExecutions = new Map<vscode.NotebookCell, vscode.NotebookCellExecution>();
  private readonly jarListener: vscode.Disposable | undefined;
  private executionCounter = 0;
  private companion: CompanionClient | undefined;
  private companionJarPath: string | undefined;

  /** Last-run define values, shown in the cell status bar. */
  readonly cellStatusStore: CellStatusStore = createCellStatusStore();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly client: CqlLanguageClient,
    private readonly jarManager?: JarReadinessManager,
    companion?: CompanionClient,
  ) {
    this.companion = companion;
    this.controller = vscode.notebooks.createNotebookController(
      CONTROLLER_ID,
      NOTEBOOK_TYPE,
      CONTROLLER_LABEL,
    );
    this.controller.supportedLanguages = ['cql'];
    this.controller.supportsExecutionOrder = true;
    this.updateControllerDescription(this.jarManager?.state);
    this.controller.executeHandler = (cells, notebook) => this.onExecute(cells, notebook);

    this.jarListener = this.jarManager?.onDidChangeState(readiness => {
      this.updateControllerDescription(readiness);
      if (
        this.companion &&
        readiness.jarPath &&
        this.companionJarPath &&
        readiness.jarPath !== this.companionJarPath
      ) {
        logger.info('[jar] Language server jar changed; resetting companion evaluator.');
        this.companion.dispose();
        this.companion = undefined;
        this.companionJarPath = undefined;
      }
    });
  }

  dispose(): void {
    this.jarListener?.dispose();
    this.controller.dispose();
    this.companion?.dispose();
    this.companion = undefined;
    this.companionJarPath = undefined;
    this.activeExecutions.clear();
    this.queues.clear();
  }

  private updateControllerDescription(readiness?: JarReadiness): void {
    switch (readiness?.state) {
      case 'downloading':
        this.controller.description =
          'Downloading CQL Language Server jar… wait until ready to run cells.';
        break;
      case 'missing':
      case 'error':
        this.controller.description =
          'CQL Language Server jar is not ready — download it or select a local jar first.';
        break;
      default:
        this.controller.description =
          'Evaluates the notebook as one CQL library, incrementally via the companion evaluator.';
        break;
    }
  }

  private onExecute(cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument): void {
    const runnable = cells.filter(
      cell => cell.kind === vscode.NotebookCellKind.Code && cell.document.languageId === 'cql',
    );
    if (runnable.length === 0) {
      return;
    }

    // Do not start executing notebook cells until a usable CQL-LS jar is ready on disk.
    if (this.jarManager) {
      const readiness = this.jarManager.refresh();
      if (readiness.state !== 'ready') {
        this.jarManager.notifyNotReady('run');
        return;
      }
    }

    const runs: CellRun[] = runnable.map(cell => {
      const stale = this.activeExecutions.get(cell);
      if (stale) {
        // A previous run of this cell is still queued or running. Finish it so VS Code does not
        // see two active executions for one cell.
        this.endExecution(stale, cell, false);
      }

      const execution = this.controller.createNotebookCellExecution(cell);
      execution.executionOrder = ++this.executionCounter;
      execution.start(Date.now());
      this.activeExecutions.set(cell, execution);
      return { cell, execution };
    });

    const key = notebook.uri.toString();
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.run(runs, notebook));
    this.queues.set(key, next);
    void next.finally(() => {
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    });
  }

  private async run(runs: CellRun[], notebook: vscode.NotebookDocument): Promise<void> {
    const requestedCellIndices = runs.map(run => run.cell.index);
    const primaryCellIndex =
      requestedCellIndices.length > 0 ? Math.min(...requestedCellIndices) : 0;

    try {
      if (notebook.isClosed) {
        for (const run of runs) {
          this.endExecution(run.execution, run.cell, false);
        }
        return;
      }

      const prepared = await this.assembleAndWrite(notebook);
      const { assembly } = prepared;

      const plan = planIncrementalExecution({
        segments: assembly.segments,
        primaryCellIndex,
        requestedCellIndices,
      });
      const planTargets = new Set(plan.targetCellIndices);
      runs = this.expandRunsToSuffix(runs, notebook, plan.targetCellIndices);

      // Data context (IG test case, terminology, includes) is resolved per run: the user can
      // switch test cases between executions (ADR 0011).
      const data = await resolveDataContext(notebook);

      const outcome = await this.evaluateLibrary({
        request: buildExecuteRequest(
          assembly.libraryName,
          prepared.directory,
          prepared.metadata,
          prepared.fhirVersion,
          data,
        ),
        sessionId: prepared.sessionId,
        libraryDir: prepared.directory.fsPath,
        libraryName: assembly.libraryName,
        libraryVersion: assembly.libraryVersion,
        fhirVersion: prepared.fhirVersion,
        expressions: plan.evaluate,
        invalidate: plan.invalidate,
        reset: plan.reset,
        clearCache: plan.clearCache,
        data,
      });
      const response = outcome.response;

      const mapping = mapExecutionResult({
        assembly,
        response,
        targetCellIndices: plan.targetCellIndices,
        primaryCellIndex,
      });

      this.recordCellStatuses({
        notebookUri: notebook.uri.toString(),
        assembly,
        outcome,
        targetCellIndices: plan.targetCellIndices,
        success: mapping.success,
      });

      for (const run of runs) {
        if (planTargets.has(run.cell.index)) {
          const outputs = toNotebookOutputs(mapping.outputs.get(run.cell.index) ?? []);
          await this.replaceOutput(run.execution, run.cell, outputs);
        }
        this.endExecution(run.execution, run.cell, mapping.success);
      }

      if (!mapping.success && mapping.error) {
        logger.warn(`CQL evaluation failed: ${mapping.error}`);
        void vscode.window
          .showErrorMessage('CQL evaluation failed. See the cell output for details.', 'Show Log')
          .then(selection => {
            if (selection === 'Show Log') {
              void vscode.commands.executeCommand('cqlNotebook.showOutput');
            }
          });
      }
    } catch (error) {
      logger.error('CQL notebook execution failed.', error);
      const message = error instanceof Error ? error.message : String(error);

      for (const run of runs) {
        this.cellStatusStore.clear(notebook.uri.toString(), run.cell.index);
      }
      for (const run of runs) {
        // Match the mapper's behavior: only the first executed cell carries the failure output.
        const outputs =
          run.cell.index === primaryCellIndex
            ? toNotebookOutputs([{ type: 'error', error: toError(error) }])
            : [];
        await this.replaceOutput(run.execution, run.cell, outputs);
        this.endExecution(run.execution, run.cell, false);
      }

      const actions =
        error instanceof JarResolutionError || error instanceof JavaRequirementError
          ? ['Show Log', 'Open Settings']
          : ['Show Log'];
      void vscode.window
        .showErrorMessage(`CQL notebook execution failed: ${message}`, ...actions)
        .then(selection => {
          if (selection === 'Show Log') {
            void vscode.commands.executeCommand('cqlNotebook.showOutput');
          } else if (selection === 'Open Settings') {
            void vscode.commands.executeCommand('cqlNotebook.openSettings');
          }
        });
    }
  }

  private async evaluateLibrary(args: {
    request: ExecuteCqlRequest;
    sessionId: string;
    libraryDir: string;
    libraryName: string;
    libraryVersion: string;
    fhirVersion: FhirVersion;
    expressions: string[];
    invalidate: string[];
    reset: boolean;
    clearCache: boolean;
    data?: DataContext;
  }): Promise<EvaluationOutcome> {
    const companion = await this.ensureCompanion();
    if (companion) {
      try {
        const result = await companion.evaluate({
          sessionId: args.sessionId,
          libraryDir: args.libraryDir,
          libraryName: args.libraryName,
          libraryVersion: args.libraryVersion,
          expressions: args.expressions,
          invalidate: args.invalidate,
          reset: args.reset,
          clearCache: args.clearCache,
          fhirVersion: args.fhirVersion,
          igRoot: args.data?.igRoot,
          modelUri: args.data?.modelUri,
          terminologyDir: args.data?.terminologyDir,
          includePaths: args.data?.includePaths,
          context: args.data?.context,
          parameters: args.data?.parameters.map(parameter => ({
            name: parameter.name,
            value: parameter.value,
          })),
        });
        return {
          response: executeResponseFromCompanion(result, args.libraryName),
          evaluated: result.ok ? (result.evaluated ?? []) : [],
          reused: result.ok ? (result.reused ?? []) : [],
          source: 'companion',
        };
      } catch (error) {
        logger.warn('Companion evaluator failed; falling back to CQL-LS.', error);
      }
    }

    return {
      response: await this.client.executeCql(args.request),
      evaluated: [],
      reused: [],
      source: 'languageServer',
    };
  }

  /**
   * Records per-cell define values (evaluated/reused/plain) for the status bar. Cells outside
   * the run keep their previous status; failed runs clear the touched cells.
   */
  private recordCellStatuses(args: {
    notebookUri: string;
    assembly: NotebookAssembly;
    outcome: EvaluationOutcome;
    targetCellIndices: readonly number[];
    success: boolean;
  }): void {
    if (!args.success) {
      for (const cellIndex of args.targetCellIndices) {
        this.cellStatusStore.clear(args.notebookUri, cellIndex);
      }
      return;
    }

    const evaluated = new Set(args.outcome.evaluated);
    const reused = new Set(args.outcome.reused);
    const plain = args.outcome.source === 'languageServer';
    const targets = new Set(args.targetCellIndices);
    const defineIndex = indexDefines(args.assembly);
    const valuesByCell = new Map<number, DefineValue[]>();

    for (const library of args.outcome.response.results ?? []) {
      for (const expression of library.expressions ?? []) {
        const segment = defineIndex.get(expression.name);
        if (!segment || !targets.has(segment.cellIndex)) {
          continue;
        }
        const status = plain
          ? 'plain'
          : reused.has(expression.name)
            ? 'reused'
            : evaluated.has(expression.name)
              ? 'evaluated'
              : 'evaluated';
        const values = valuesByCell.get(segment.cellIndex) ?? [];
        values.push({ name: expression.name, value: expression.value, status });
        valuesByCell.set(segment.cellIndex, values);
      }
    }

    const runAt = Date.now();
    for (const [cellIndex, values] of valuesByCell) {
      this.cellStatusStore.set(args.notebookUri, cellIndex, { values, success: true, runAt });
    }
    for (const cellIndex of args.targetCellIndices) {
      if (!valuesByCell.has(cellIndex)) {
        this.cellStatusStore.clear(args.notebookUri, cellIndex);
      }
    }
  }

  /**
   * Assembles the notebook into one CQL library and writes it to the generated directory.
   * Shared by execution and debugging (ADR 0003, 0009, 0010).
   */
  private async assembleAndWrite(notebook: vscode.NotebookDocument): Promise<AssembledNotebook> {
    const configuration = vscode.workspace.getConfiguration('cqlNotebook');
    const metadata = readCqlMetadata(notebook.metadata);
    const fhirVersion =
      metadata.fhirVersion ?? configuration.get<FhirVersion>('defaultFhirVersion', 'R4');

    const cells = notebook.getCells().filter(cell => cell.kind === vscode.NotebookCellKind.Code);
    const inputs: NotebookCellInput[] = cells.map(cell => ({
      index: cell.index,
      value: cell.document.getText(),
      role: readCellRole(cell.metadata),
    }));

    const orderViolations = findCellOrderViolations(inputs);
    if (orderViolations.length > 0) {
      const details = orderViolations.map(v => `cell ${v.cellIndex + 1}: ${v.message}`).join('\n');
      throw new Error(
        'Notebook cell order violates the CQL library structure (library? declarations* statements*). Move declaration cells before define/expression cells.\n' +
          details,
      );
    }

    const assembly = assembleNotebook(inputs, {
      libraryName: metadata.libraryName ?? notebookBaseName(notebook.uri),
      libraryVersion: metadata.libraryVersion,
    });

    const { directory, sessionId } = await this.prepareExecutionDirectory(notebook);
    const libraryFile = vscode.Uri.joinPath(directory, `${assembly.libraryName}.cql`);
    await vscode.workspace.fs.writeFile(
      libraryFile,
      new TextEncoder().encode(assembly.librarySource),
    );
    logger.debug(
      `Wrote library ${libraryFile.toString()} (${assembly.librarySource.length} bytes).`,
    );

    return { assembly, directory, libraryFile, sessionId, metadata, fhirVersion };
  }

  /**
   * Assembles and writes the notebook's library for a debug launch (ADR 0010). Returns
   * `undefined` when assembly fails; the command shows the error.
   */
  async resolveDebugTarget(notebook: vscode.NotebookDocument): Promise<CqlDebugTarget | undefined> {
    try {
      const prepared = await this.assembleAndWrite(notebook);
      const data = await resolveDataContext(notebook);
      return {
        assembledFile: prepared.libraryFile,
        libraryName: prepared.assembly.libraryName,
        fhirVersion: prepared.fhirVersion,
        rootDir: data ? vscode.Uri.file(data.igRoot).toString() : prepared.directory.toString(),
        testCaseUri: data?.modelUri,
        segments: prepared.assembly.segments.map(segment => ({
          cellIndex: segment.cellIndex,
          startLine: segment.startLine,
        })),
      };
    } catch (error) {
      logger.error('Could not assemble the notebook for debugging.', error);
      return undefined;
    }
  }

  /**
   * Creates executions for suffix cells the user did not explicitly run, so downstream
   * defines get fresh outputs (ADR 0009).
   */
  private expandRunsToSuffix(
    runs: CellRun[],
    notebook: vscode.NotebookDocument,
    targetCellIndices: readonly number[],
  ): CellRun[] {
    const byIndex = new Map(runs.map(run => [run.cell.index, run]));
    const expanded = [...runs];
    for (const index of targetCellIndices) {
      if (byIndex.has(index) || index < 0 || index >= notebook.cellCount) {
        continue;
      }
      const cell = notebook.cellAt(index);
      if (cell.kind !== vscode.NotebookCellKind.Code || cell.document.languageId !== 'cql') {
        continue;
      }
      const stale = this.activeExecutions.get(cell);
      if (stale) {
        this.endExecution(stale, cell, false);
      }
      const execution = this.controller.createNotebookCellExecution(cell);
      execution.executionOrder = ++this.executionCounter;
      execution.start(Date.now());
      this.activeExecutions.set(cell, execution);
      const run = { cell, execution };
      byIndex.set(index, run);
      expanded.push(run);
    }
    expanded.sort((a, b) => a.cell.index - b.cell.index);
    return expanded;
  }

  private async ensureCompanion(): Promise<CompanionClient | undefined> {
    if (this.companion) {
      return this.companion;
    }

    const classesDir = path.join(this.context.extensionPath, 'evaluator', 'classes');
    if (!existsSync(classesDir)) {
      logger.warn(
        `Companion evaluator classes were not found at ${classesDir}; using CQL-LS whole-library evaluation.`,
      );
      return undefined;
    }

    try {
      const configuration = vscode.workspace.getConfiguration('cqlNotebook');
      const java = await findJava(configuration.get<string>('javaPath', ''));
      logger.info(`Using Java ${java.version} from ${java.source} (${java.executable})`);
      const jarPath = await resolveLanguageServerJar(this.context, 'companion evaluator');
      this.companion = new CompanionClient({
        javaExecutable: java.executable,
        jarPath,
        classesDir,
      });
      this.companionJarPath = jarPath;
      return this.companion;
    } catch (error) {
      // Java and jar resolution are shared prerequisites for CQL-LS too. Rethrowing avoids
      // silently falling back to CQL-LS and retrying the exact same failing jar download.
      if (error instanceof JarResolutionError || error instanceof JavaRequirementError) {
        throw error;
      }
      logger.warn(
        'Companion evaluator is unavailable; using CQL-LS whole-library evaluation.',
        error,
      );
      return undefined;
    }
  }

  private async prepareExecutionDirectory(
    notebook: vscode.NotebookDocument,
  ): Promise<{ directory: vscode.Uri; sessionId: string }> {
    const sessionId = notebookSessionId(notebook.uri);

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(notebook.uri);
    if (workspaceFolder) {
      const root = vscode.Uri.joinPath(workspaceFolder.uri, GENERATED_DIRECTORY);
      await vscode.workspace.fs.createDirectory(root);

      // Keep generated libraries out of source control even if the user's .gitignore does not
      // mention the directory.
      const gitignore = vscode.Uri.joinPath(root, '.gitignore');
      if (!(await fileExists(gitignore))) {
        await vscode.workspace.fs.writeFile(gitignore, new TextEncoder().encode('*\n'));
      }

      const directory = vscode.Uri.joinPath(root, sessionId);
      await vscode.workspace.fs.createDirectory(directory);
      return { directory, sessionId };
    }

    const directory = vscode.Uri.joinPath(this.context.globalStorageUri, 'notebooks', sessionId);
    await vscode.workspace.fs.createDirectory(directory);
    return { directory, sessionId };
  }

  private async replaceOutput(
    execution: vscode.NotebookCellExecution,
    cell: vscode.NotebookCell,
    outputs: vscode.NotebookCellOutput[],
  ): Promise<void> {
    try {
      await execution.replaceOutput(outputs);
    } catch (error) {
      // The cell or notebook can disappear while evaluation is in flight.
      logger.debug(
        `Could not update output for cell ${cell.index}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private endExecution(
    execution: vscode.NotebookCellExecution,
    cell: vscode.NotebookCell,
    success: boolean,
  ): void {
    try {
      execution.end(success);
    } catch (error) {
      logger.debug(
        `Could not finish execution for cell ${cell.index}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (this.activeExecutions.get(cell) === execution) {
      this.activeExecutions.delete(cell);
    }
  }
}

function buildExecuteRequest(
  libraryName: string,
  directory: vscode.Uri,
  metadata: CqlNotebookMetadata,
  fhirVersion: FhirVersion,
  data?: DataContext,
): ExecuteCqlRequest {
  const libraryUri = directory.toString();

  // vscode-cql semantics (ADR 0011): rootDir is the IG root, model.modelUri is the selected
  // test-case folder, terminologyUri points at the vocabulary valuesets. libraryUri stays the
  // generated directory because that is where the assembled library lives.
  const rootDir = data ? vscode.Uri.file(data.igRoot).toString() : libraryUri;
  const terminologyDir = data
    ? path.join(data.igRoot, 'input', 'vocabulary', 'valueset')
    : undefined;
  const terminologyUri =
    terminologyDir && existsSync(terminologyDir)
      ? vscode.Uri.file(terminologyDir).toString()
      : null;

  return {
    fhirVersion,
    rootDir,
    optionsPath: null,
    libraries: [
      {
        libraryName,
        // The server expects the CQL *directory*, not the library file.
        libraryUri,
        libraryVersion: null,
        terminologyUri,
        model: data?.modelUri !== undefined ? { modelName: 'FHIR', modelUri: data.modelUri } : null,
        // A selected test case's Patient context wins over notebook metadata.
        context:
          data?.context ??
          (metadata.contextName && metadata.contextValue !== undefined
            ? {
                contextName: metadata.contextName,
                contextValue: metadata.contextValue,
              }
            : null),
        parameters: (data?.parameters ?? []).map(parameter => ({
          parameterName: parameter.name,
          parameterValue: parameter.value,
        })),
      },
    ],
  };
}

function notebookSessionId(uri: vscode.Uri): string {
  return createHash('sha256').update(uri.toString()).digest('hex').slice(0, 12);
}

function executeResponseFromCompanion(
  response: EvaluateResponse,
  libraryName: string,
): ExecuteCqlResponse {
  if (!response.ok) {
    return {
      results: [
        {
          libraryName,
          expressions: [{ name: 'Error', value: response.error || 'Companion evaluation failed.' }],
        },
      ],
      logs: response.logs ?? [],
    };
  }

  return {
    results: [
      {
        libraryName: response.libraryName || libraryName,
        expressions: (response.expressions ?? []).map(item => ({
          name: item.name,
          value: item.value,
        })),
      },
    ],
    logs: response.logs ?? [],
  };
}

function notebookBaseName(uri: vscode.Uri): string {
  const last =
    uri.path
      .split('/')
      .filter(segment => segment.length > 0)
      .pop() ?? '';
  return last.replace(/\.cqlnb$/i, '') || 'CqlNotebook';
}

function toNotebookOutputs(mapped: readonly MappedOutput[]): vscode.NotebookCellOutput[] {
  if (mapped.length === 0) {
    return [];
  }

  const items: vscode.NotebookCellOutputItem[] = [];
  for (const output of mapped) {
    switch (output.type) {
      case 'text':
        items.push(vscode.NotebookCellOutputItem.text(output.text, output.mime ?? 'text/plain'));
        break;
      case 'json':
        items.push(vscode.NotebookCellOutputItem.json(output.value, output.mime));
        break;
      case 'error':
        items.push(vscode.NotebookCellOutputItem.error(output.error));
        break;
    }
  }

  return [new vscode.NotebookCellOutput(items)];
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
