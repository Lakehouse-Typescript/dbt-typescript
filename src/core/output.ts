import { AsyncLocalStorage } from "node:async_hooks";

export interface DbtRunnerOptions {
  /** Receive rendered command output, including line endings, in place of terminal writes. */
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  /** Cancel the current command without installing a process signal handler. */
  signal?: AbortSignal;
}

const destinations = new AsyncLocalStorage<DbtRunnerOptions>();

export function withRunnerOptions<T>(options: DbtRunnerOptions, work: () => T): T {
  return destinations.run(options, work);
}

export function runnerOptions(): DbtRunnerOptions | undefined {
  return destinations.getStore();
}

export function writeOutput(stream: "stdout" | "stderr", text: string): void {
  const sink = runnerOptions()?.onOutput;
  if (sink) sink(stream, text);
  else process[stream].write(text);
}
