
export const usesLeanContext = model => /^lfm3(?::|$)/i.test(String(model));
export const LEAN_CONTEXT_RULE = '\n\nUse current work notes as the authority for activities, participants and recipients. Matter context only clarifies a subject already mentioned. Do not turn prior calls, messages, issues or closing work into new tasks. Expand the steps within the stated work proportionately; keep unspecified recipients general.';

// Activity history is deliberately excluded: matching a person does not establish a current task.
export function relevantMatterContext(db, matterId, today, brief) {
  if (!matterId) return null;
  const matter = db.prepare('SELECT cm_number,short_name FROM matters WHERE id=?').get(matterId);
  if (!matter) return null;
  return `Matter: ${matter.cm_number} — ${matter.short_name || ''}. Use this only to identify the matter; the current notes specify the work.`;
}
