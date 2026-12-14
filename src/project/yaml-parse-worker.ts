import { parentPort } from "node:worker_threads";
import { DbtError } from "../core/errors.js";
import {
  parsePropertyYaml,
  parseUnrenderedPropertyYaml,
  type ParsedPropertyYaml,
  type PropertyYamlFileInput,
  type SerializedPropertyYamlError,
} from "./yaml-parse.js";

interface ParseRequest extends PropertyYamlFileInput {
  id: number;
}

interface ParseResponse {
  id: number;
  result: ParsedPropertyYaml;
}

const port = parentPort;
if (!port) throw new Error("YAML parse worker must run in a worker thread");

port.on("message", (request: ParseRequest) => {
  let response: ParseResponse;
  try {
    response = {
      id: request.id,
      result: {
        value: parsePropertyYaml(request.source, request.filePath),
        unrenderedValue: request.rawSource === undefined ? undefined : parseUnrenderedPropertyYaml(request.rawSource),
      },
    };
  } catch (error) {
    response = {
      id: request.id,
      result: {
        unrenderedValue: undefined,
        error: {
          message: error instanceof Error ? error.message : String(error),
          code: error instanceof DbtError ? error.code : "INVALID_PROPERTY_YAML",
          ...(error instanceof DbtError && error.filePath !== undefined ? { filePath: error.filePath } : { filePath: request.filePath }),
        } satisfies SerializedPropertyYamlError,
      },
    };
  }
  port.postMessage(response);
});
