import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { DbtError } from "../core/errors.js";
import {
  parsePropertyYaml,
  parseUnrenderedPropertyYaml,
  type ParsedPropertyYaml,
  type PropertyYamlFileInput,
  type SerializedPropertyYamlError,
} from "./yaml-parse.js";

interface WorkerResponse {
  id: number;
  result: ParsedPropertyYaml;
}

interface ParseTask {
  id: number;
  input: PropertyYamlFileInput;
  resolve: (response: WorkerResponse) => void;
  reject: (error: Error) => void;
}

interface WorkerState {
  worker: Worker;
  task: ParseTask | undefined;
}

export class PropertyYamlParser {
  private readonly parallel: boolean;
  private readonly workers: WorkerState[] = [];
  private readonly queue: ParseTask[] = [];
  private nextTaskId = 0;
  private failure: Error | undefined;
  private closing = false;

  constructor(parallel: boolean) {
    this.parallel = parallel;
  }

  async parse(files: PropertyYamlFileInput[]): Promise<Map<string, ParsedPropertyYaml>> {
    if (files.length === 0) return new Map();
    const workerCount = this.parallel ? Math.min(files.length, availableParallelism()) : 1;
    if (workerCount <= 1) {
      const parsed = new Map<string, ParsedPropertyYaml>();
      for (const file of files) {
        try {
          parsed.set(file.filePath, {
            value: parsePropertyYaml(file.source, file.filePath),
            unrenderedValue: file.rawSource === undefined ? undefined : parseUnrenderedPropertyYaml(file.rawSource),
          });
        } catch (error) {
          parsed.set(file.filePath, { unrenderedValue: undefined, error: serializeError(error, file.filePath) });
        }
      }
      return parsed;
    }

    await this.ensureWorkers(workerCount);
    const tasks = files.map(
      (input) =>
        new Promise<WorkerResponse>((resolve, reject) => {
          if (this.failure) {
            reject(this.failure);
            return;
          }
          this.queue.push({ id: this.nextTaskId++, input, resolve, reject });
        }),
    );
    this.dispatchTasks();
    const taskResults = await Promise.all(tasks);
    const parsed = new Map<string, ParsedPropertyYaml>();
    for (let index = 0; index < files.length; index += 1) {
      const result = taskResults[index]?.result;
      if (result === undefined) throw new DbtError("YAML parse worker returned no result", { code: "YAML_PARSE_WORKER" });
      parsed.set(files[index]!.filePath, result);
    }
    return parsed;
  }

  async close(): Promise<void> {
    this.closing = true;
    const workers = this.workers.splice(0);
    await Promise.all(workers.map(({ worker }) => worker.terminate()));
  }

  private async ensureWorkers(count: number): Promise<void> {
    while (this.workers.length < count) {
      const worker = new Worker(new URL("./yaml-parse-worker.js", import.meta.url));
      const state: WorkerState = { worker, task: undefined };
      this.workers.push(state);
      worker.on("message", (response: WorkerResponse) => this.onWorkerMessage(state, response));
      worker.on("error", (error: Error) => this.failWorkers(error));
      worker.on("exit", (code: number) => {
        if (!this.closing) this.failWorkers(new Error(`YAML parse worker exited with code ${code}`));
      });
    }
  }

  private onWorkerMessage(state: WorkerState, response: WorkerResponse): void {
    const task = state.task;
    if (!task || task.id !== response.id) {
      this.failWorkers(new Error("YAML parse worker returned an unexpected response"));
      return;
    }
    state.task = undefined;
    task.resolve(response);
    this.dispatchTasks();
  }

  private dispatchTasks(): void {
    if (this.failure) return;
    for (const state of this.workers) {
      if (state.task) continue;
      const task = this.queue.shift();
      if (!task) return;
      state.task = task;
      try {
        state.worker.postMessage({ ...task.input, id: task.id });
      } catch (error) {
        this.failWorkers(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  private failWorkers(error: Error): void {
    if (this.failure) return;
    this.failure = new DbtError(`Parallel YAML parsing failed: ${error.message}`, { code: "YAML_PARSE_WORKER" });
    for (const state of this.workers) {
      state.task?.reject(this.failure);
      state.task = undefined;
      void state.worker.terminate();
    }
    for (const task of this.queue.splice(0)) task.reject(this.failure);
  }
}

function serializeError(error: unknown, filePath: string): SerializedPropertyYamlError {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: error instanceof DbtError ? error.code : "INVALID_PROPERTY_YAML",
    ...(error instanceof DbtError && error.filePath !== undefined ? { filePath: error.filePath } : { filePath }),
  };
}
