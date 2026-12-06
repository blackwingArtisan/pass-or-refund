/**
 * Each test file gets its own data dir. Files that share a worker would otherwise share daily
 * money and AI spend counters, so a run on a machine with fewer workers could hit the daily caps.
 */
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

process.env.KIT_DATA_DIR = path.join(os.tmpdir(), `kit-test-data-${process.ppid}-${process.env.VITEST_POOL_ID ?? "0"}-${randomUUID()}`);
