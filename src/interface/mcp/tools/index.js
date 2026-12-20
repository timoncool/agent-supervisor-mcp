import { cancelWorkerTool, createWorkerTool, preflightWorkerTool, resumeWorkerTool } from "./dispatch.js";
import { cleanupTool, landWorkerTool, verifyPushTool } from "./deliver.js";
import { factsTool, getArtifactTool, reviewTool } from "./optional.js";
import { askWorkerTool, describeSessionTool, findWorksTool, getWorkerDiffTool, getWorkerTool } from "./read.js";
import { noteWorkerTool } from "./lead.js";
import { pollWorkersTool, waitWorkersTool } from "./track.js";

// The order is the order tools/list returns, which is the order a model reads
// them in: the path of a batch from preflight to cleanup.
export const TOOLS = [
  preflightWorkerTool, createWorkerTool, resumeWorkerTool, cancelWorkerTool,
  pollWorkersTool, waitWorkersTool,
  getWorkerTool, getWorkerDiffTool, askWorkerTool,
  landWorkerTool, verifyPushTool, cleanupTool,
  findWorksTool, describeSessionTool, noteWorkerTool
];
// The fact ledger, independent review and raw artifacts are rarely needed and
// cost context in every session, so they are opt-in.
export const OPTIONAL_TOOLS = [factsTool, reviewTool, getArtifactTool];
