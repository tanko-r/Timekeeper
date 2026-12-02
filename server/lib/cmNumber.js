// The CM number (client/matter) is the derived string client_number-matter_number,
// e.g. "100001-000012". Client and matter numbers are each exactly six digits —
// or the placeholder "$1" (2026-12-01 feedback: the "Pending" matter, used for
// time whose real matter isn't known yet, is numbered "$1-$1"). The database
// CHECK constraints mirror this rule (see the placeholder migration in db.js).
const PART = String.raw`(?:\d{6}|\$1)`;

export const SIX = new RegExp(`^${PART}$`);
export const CM_RE = new RegExp(`^${PART}-${PART}$`);

export function buildCmNumber(clientNumber, matterNumber) {
  return `${clientNumber}-${matterNumber}`;
}

export function splitCmNumber(cm) {
  const m = new RegExp(`^(${PART})-(${PART})$`).exec(String(cm ?? ''));
  return m ? { clientNumber: m[1], matterNumber: m[2] } : null;
}
