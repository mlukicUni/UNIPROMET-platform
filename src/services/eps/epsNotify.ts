import { publicUrl } from '../../utils/appConfig';
import { sendDmsMail } from '../dms/dmsMail';
import { listDocuments } from './epsIntake';

/**
 * Mail kad automatski servis (eps_dms_fetch) preuzme novi račun za struju. Šalje se tek kad se čitanje završi,
 * na primaoce upisane u servisu. Dok računa nema, ne šalje se ništa.
 */

const MONTH_NAMES = ['januar', 'februar', 'mart', 'april', 'maj', 'jun', 'jul', 'avgust', 'septembar', 'oktobar', 'novembar', 'decembar'];
const rsd = (para: number) => (para / 100).toLocaleString('sr-Latn-RS', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' RSD';
const kwh = (n: number) => n.toLocaleString('sr-Latn-RS') + ' kWh';
const day = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.') + '.';

export function newInvoiceMail(documentId: number): { subject: string; text: string } | null {
  const d = listDocuments().find(x => x.id === documentId);
  if (!d) return null;
  const period = d.year && d.month ? ` za ${MONTH_NAMES[d.month - 1]} ${d.year}.` : '';
  const booked = d.status === 'proknjizen';
  const lines = [
    `Iz DMS-a je preuzet novi račun za struju${period || '.'}`,
    '',
    d.invoice_no ? `Broj računa: ${d.invoice_no}` : `Fajl: ${d.file_name}`,
    booked && d.kwh != null ? `Potrošnja pogona: ${kwh(d.kwh)}` : '',
    booked && d.ukupno != null ? `Iznos za pogone (sa PDV-om, bez stanova): ${rsd(d.ukupno)}` : '',
    booked && d.due_on ? `Dospeće: ${day(d.due_on)}` : '',
    '',
    booked ? 'Račun je pročitan i proknjižen.'
      : d.status === 'za_proveru' ? 'Račun je pročitan, ali provere nisu prošle. Potrebno je da ga pregledate na platformi.'
        : 'Račun je preuzet, ali čitanje nije uspelo. Pokrenite ga ponovo na platformi.',
    '',
    `EPS POTROŠNJA → Računi za struju: ${publicUrl()}`,
    '',
    'Ovo je automatsko obaveštenje iz UNIPROMET Admin platforme.'
  ];
  // Izostavljeni podaci ne ostavljaju duple prazne redove
  const text = lines.filter((l, i) => l || lines[i - 1]).join('\n').replace(/\n{3,}/g, '\n\n');
  return { subject: `Stigao je novi račun za struju${period}${booked ? '' : ' (potrebna provera)'}`, text };
}

/** Vraća false kad nema kome da se pošalje */
export async function sendNewInvoiceMail(documentId: number, recipients: string[]): Promise<boolean> {
  const mail = recipients.length ? newInvoiceMail(documentId) : null;
  if (!mail) return false;
  await sendDmsMail(mail.subject, mail.text, recipients);
  return true;
}
