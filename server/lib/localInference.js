export function isAcceleratedQwen(model) {
  return /^(?:qwen3\.6-35b|qwen3\.8)(?::|$)/i.test(String(model));
}

export function localInferenceOptions(model, options = {}) {
  if (!isAcceleratedQwen(model)) return options;
  return { ...options, num_ctx: 16384, num_batch: /^qwen3\.8/i.test(model) ? 64 : 512 };
}
