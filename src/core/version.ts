import { createRequire } from "node:module";

export const ENGINE_VERSION: string = createRequire(import.meta.url)("../../package.json").version;
export const DBT_VERSION = "2.0.15";
