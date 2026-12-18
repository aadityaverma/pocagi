// Formula engine (lane D). MIT stack: fast-formula-parser + @formulajs/formulajs + our own dependency graph.
import { buildGraph as build } from "./graph.js";
import { fillMissingCache } from "./engine.js";

/**
 * Parse every formula and build the dependency graph.
 * @param {import("../model/types.js").Workbook} workbook
 */
export function buildGraph(workbook) {
  return fillMissingCache(build(workbook));
}

export { recalc, whatIf, explain, matchReport, publicValue, sameValue } from "./engine.js";
export { supportedFunctions, functionsIn, classifyFormula } from "./functions.js";
