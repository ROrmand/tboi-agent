// Shared by the sandboxed launcher and the main process.
export const DEFAULT_GENERATION_TOKENS = 8192;
export const MIN_GENERATION_TOKENS = 512;
export const MAX_GENERATION_TOKENS = 32768;

export function validGenerationBudget(value) {
  return Number.isInteger(value) && value >= MIN_GENERATION_TOKENS && value <= MAX_GENERATION_TOKENS;
}
