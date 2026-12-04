import { splitCmNumber } from './cmNumber.js';

// TimeSaver uses CRLF records and reads the billing task code from u2.
export function formatTimEntries(entries) {
  return entries.map((entry) => {
    const cmNumber = entry.cm.cm_number;
    const { clientNumber } = splitCmNumber(cmNumber);
    const seconds = String(Math.round((Number(entry.total) || 0) * 3600));
    const [year, month, day] = entry.date.split('-');
    const narrative = String(entry.narrative || '').replace(/\|/g, '/').replace(/[\r\n]+/g, ' ');

    return [
      `am=${seconds}`,
      'billed=N',
      `billing=${entry.billable ? 'Y' : 'N'}`,
      `cl=${clientNumber}`,
      'ex=N',
      'f=TIME',
      `ma=${cmNumber}`,
      `na=${narrative}`,
      `ss=888888${seconds.padStart(6, '0')}`,
      ...(entry.billing_task_code ? [`u2=${entry.billing_task_code}`] : []),
      `wd=${month}/${day}/${year}`,
    ].join('|') + '\r\n';
  }).join('');
}
