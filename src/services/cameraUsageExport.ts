import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import { addSheet, addEntitySheet, Col, Cell, Section, MAX_TABS } from './cameraAccessExport';
import { publicUrl } from '../utils/appConfig';
import {
  UsageFilter, usageSummary, usageUsers, usageUserDetail, usageCameras, usageCameraDetail, usageSessionsForExport
} from './cameraUsageQueries';

/**
 * Izvoz „Korišćenje kamera“ u Excel (isti izgled kao izvoz dozvola).
 * Pregled po korisniku / kameri: prvi list „Pregled“, a svaki izabrani korisnik odnosno kamera dobija svoj list
 * (podaci, kamere / korisnici, dani, sesije; jedna stavka po redu). Više od MAX_TABS stavki: zajedničke tabele.
 */
export type UsageExportView = 'overview' | 'users' | 'cameras' | 'sessions';

const MODE_LABEL: Record<string, string> = { single: 'Pojedinačno', tab: 'Monitoring tab', playback: 'Snimci', list: 'Lista kamera' };

export function fmtDur(sec: number): string {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return `${sec} s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h === 0) return `${m} min${sec % 60 ? ` ${sec % 60} s` : ''}`;
  return `${h} h ${String(m).padStart(2, '0')} min`;
}
const mins = (sec: number) => Math.round((Number(sec) || 0) / 6) / 10;
const tm = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('sr-RS') : '');

const NUM = (header: string, width = 14): Col => ({ header, width, center: true });

export function buildUsageWorkbook(view: UsageExportView, f: UsageFilter, keys: string[] | null, filters: string[]): ExcelJS.Workbook {
  const now = new Date();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'UNIPROMET DOO ČAČAK';
  wb.lastModifiedBy = 'UNIPROMET Centralni IT Admin Panel';
  wb.created = now;
  let logoId: number | null = null;
  const logoPath = path.join(process.cwd(), 'public', 'assets', 'unipromet_logo.png');
  if (fs.existsSync(logoPath)) logoId = wb.addImage({ buffer: fs.readFileSync(logoPath) as any, extension: 'png' });

  const stamp = `Datum izvoza: ${now.toLocaleDateString('sr-RS')} u ${now.toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' })}`;
  const filterText = filters.map(x => String(x).slice(0, 200)).filter(Boolean).join('   |   ');
  const tail = filterText ? `   |   ${filterText}` : '';
  const pick = (k: string) => !keys || keys.includes(k);
  const link = (id: string | null): Cell => (id ? { text: 'Otvori kameru', link: `${publicUrl()}/kamera/${encodeURIComponent(id)}` } : '');

  const used = new Set<string>(['pregled']);
  const sheetName = (base: string, alt?: string): string => {
    const fit = (s: string) => s.replace(/[\\/*?:[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'List';
    for (const c of [fit(base), alt ? fit(alt) : '']) {
      if (c && !used.has(c.toLowerCase())) { used.add(c.toLowerCase()); return c; }
    }
    const root = fit(base);
    for (let i = 2; ; i++) {
      const suf = ` (${i})`;
      const cand = root.slice(0, 31 - suf.length) + suf;
      if (!used.has(cand.toLowerCase())) { used.add(cand.toLowerCase()); return cand; }
    }
  };
  const tabLink = (name: string): string => `#'${name.replace(/'/g, "''")}'!A1`;
  const table = (name: string, title: string, label: string, count: number, cols: Col[], rows: Cell[][]) =>
    addSheet(wb, logoId, name, `UNIPROMET DOO ČAČAK — ${title}`, `${stamp}   |   ${label}: ${count}   |   Redova u tabeli: ${rows.length}${tail}`, cols, rows);

  const SESSION_COLS: Col[] = [
    { header: 'Korisnik', width: 28 }, { header: 'E-pošta', width: 34 }, { header: 'Kamera', width: 30 }, { header: 'IP / Mrežni slot', width: 20 },
    { header: 'Lokacija', width: 20 }, { header: 'Snimač', width: 22 }, { header: 'Način', width: 16 }, { header: 'Izvor', width: 34 },
    { header: 'Kvalitet', width: 10, center: true }, { header: 'Početak', width: 20 }, { header: 'Kraj', width: 20 },
    { header: 'Trajanje', width: 14, center: true }, { header: 'Trajanje (s)', width: 12, center: true }, { header: 'Adresa računara', width: 16 }
  ];
  const sessionRow = (s: any): Cell[] => [
    s.user_name || s.user_email, s.user_email, s.camera_name, s.camera_ip, s.location, s.recorder, MODE_LABEL[s.mode] || s.mode,
    s.source || '', s.quality === 'main' ? 'HD' : 'SD', tm(s.started_at), s.ended_at ? tm(s.ended_at) : 'uživo', fmtDur(s.duration_sec), s.duration_sec, s.client_ip || ''
  ];

  if (view === 'overview') {
    const d = usageSummary(f);
    const modeOf = (m: string) => d.byMode.find((x: any) => x.mode === m) || { seconds: 0, sessions: 0 };
    table('Pregled', 'KORIŠĆENJE KAMERA: PREGLED', 'Period', 1, [{ header: 'Pokazatelj', width: 36 }, { header: 'Vrednost', width: 24 }, { header: 'Vrednost (s)', width: 16, center: true }], [
      ['Ukupno gledanje', fmtDur(d.totals.seconds), d.totals.seconds], ['Broj sesija', d.totals.sessions, d.totals.sessions],
      ['Broj korisnika', d.totals.users, d.totals.users], ['Broj gledanih kamera', d.totals.cameras, d.totals.cameras],
      ...(['single', 'tab', 'playback', 'list'] as const).map(m => [`${MODE_LABEL[m]} (vreme)`, fmtDur(modeOf(m).seconds), modeOf(m).seconds] as Cell[]),
      ...(['single', 'tab', 'playback', 'list'] as const).map(m => [`${MODE_LABEL[m]} (sesija)`, modeOf(m).sessions, modeOf(m).sessions] as Cell[])
    ]);
    table('Po danima', 'KORIŠĆENJE KAMERA: PO DANIMA', 'Dana', d.byDay.length, [{ header: 'Dan', width: 14 }, { header: 'Ukupno', width: 16, center: true }, NUM('Ukupno (min)'), NUM('Sesija'), NUM('Korisnika')],
      d.byDay.map((x: any) => [x.day, fmtDur(x.seconds), mins(x.seconds), x.sessions, x.users]));
    table('Po satima', 'KORIŠĆENJE KAMERA: PO SATIMA POČETKA', 'Sati', 24, [{ header: 'Sat početka', width: 14 }, { header: 'Ukupno', width: 16, center: true }, NUM('Ukupno (min)')],
      d.byHour.map((s: number, h: number) => [`${String(h).padStart(2, '0')}:00`, fmtDur(s), mins(s)]));
    table('Najgledanije kamere', 'KORIŠĆENJE KAMERA: NAJGLEDANIJE KAMERE', 'Kamera', d.topCameras.length,
      [{ header: 'Kamera', width: 30 }, { header: 'IP / Mrežni slot', width: 20 }, { header: 'Lokacija', width: 20 }, { header: 'Ukupno', width: 16, center: true }, NUM('Ukupno (min)'), NUM('Sesija'), NUM('Korisnika'), { header: 'Otvori u platformi', width: 20 }],
      d.topCameras.map((c: any) => [c.name, c.ip, c.location, fmtDur(c.seconds), mins(c.seconds), c.sessions, c.users, link(c.id)]));
    table('Najaktivniji korisnici', 'KORIŠĆENJE KAMERA: NAJAKTIVNIJI KORISNICI', 'Korisnika', d.topUsers.length,
      [{ header: 'Korisnik', width: 28 }, { header: 'E-pošta', width: 34 }, { header: 'Ukupno', width: 16, center: true }, NUM('Ukupno (min)'), NUM('Sesija'), NUM('Kamera')],
      d.topUsers.map((u: any) => [u.name || u.email, u.email, fmtDur(u.seconds), mins(u.seconds), u.sessions, u.cameras]));
  } else if (view === 'sessions') {
    const rows = usageSessionsForExport(f);
    table('Dnevnik sesija', 'KORIŠĆENJE KAMERA: DNEVNIK SESIJA', 'Sesija', rows.length, SESSION_COLS, rows.map(sessionRow));
  } else if (view === 'users') {
    const users = usageUsers(f).filter((u: any) => pick(u.key));
    const modeCols = [NUM('Pojedinačno'), NUM('Monitoring tab'), NUM('Snimci')];
    const withTabs = users.length <= MAX_TABS;
    const nameOf = new Map<string, string>();
    if (withTabs) users.forEach((u: any) => nameOf.set(u.key, sheetName(u.name || u.email || u.key, u.email)));
    const note = users.length > MAX_TABS ? `   |   Zbog broja korisnika (${users.length} > ${MAX_TABS}) nisu pravljeni pojedinačni listovi` : '   |   Svaki korisnik ima poseban list (klik na ime)';
    addSheet(wb, logoId, 'Pregled', 'UNIPROMET DOO ČAČAK — KORIŠĆENJE KAMERA: PO KORISNIKU', `${stamp}   |   Korisnika: ${users.length}${tail}${note}`, [
      { header: 'Korisnik', width: 28 }, { header: 'E-pošta', width: 34 }, ...modeCols, NUM('Lista kamera'), { header: 'Ukupno', width: 16, center: true }, NUM('Ukupno (min)'), NUM('Sesija'), NUM('Kamera'), { header: 'Poslednje gledanje', width: 22 }
    ], users.map((u: any) => [
      nameOf.has(u.key) ? { text: u.name || u.email, link: tabLink(nameOf.get(u.key)!) } : (u.name || u.email), u.email,
      fmtDur(u.single_sec), fmtDur(u.tab_sec), fmtDur(u.playback_sec), fmtDur(u.list_sec), fmtDur(u.seconds), mins(u.seconds), u.sessions, u.cameras, tm(u.last_seen)
    ]));
    if (withTabs) {
      for (const u of users as any[]) {
        const det = usageUserDetail(u.key, f);
        const sess = usageSessionsForExport({ ...f, userKeys: [u.key] });
        const sections: Section[] = [
          { title: 'Podaci o korisniku', cols: [{ header: 'Polje', width: 26 }, { header: 'Vrednost', width: 46 }], rows: [
            ['Korisnik', u.name || u.email], ['E-pošta', u.email], ['Ukupno gledanje', fmtDur(u.seconds)], ['Broj sesija', u.sessions], ['Broj kamera', u.cameras], ['Poslednje gledanje', tm(u.last_seen)]
          ] },
          { title: `Po danima: ${det.days.length}`, cols: [{ header: 'Dan', width: 14 }, { header: 'Ukupno', width: 16, center: true }, NUM('Sesija'), NUM('Kamera')], rows: det.days.map((x: any) => [x.day, fmtDur(x.seconds), x.sessions, x.cameras]) },
          { title: `Kamere: ${det.cameras.length}`, cols: [{ header: 'Kamera', width: 30 }, { header: 'IP / Mrežni slot', width: 20 }, { header: 'Lokacija', width: 20 }, { header: 'Snimač', width: 22 }, NUM('Pojedinačno'), NUM('Monitoring tab'), NUM('Snimci'), NUM('Lista kamera'), { header: 'Ukupno', width: 16, center: true }, NUM('Sesija'), { header: 'Otvori u platformi', width: 20 }],
            rows: det.cameras.map((c: any) => [c.name, c.ip, c.location, c.recorder, fmtDur(c.single_sec), fmtDur(c.tab_sec), fmtDur(c.playback_sec), fmtDur(c.list_sec), fmtDur(c.seconds), c.sessions, link(c.id)]) },
          { title: `Sesije: ${sess.length}`, cols: SESSION_COLS, rows: sess.map(sessionRow) }
        ];
        addEntitySheet(wb, logoId, nameOf.get(u.key)!, `UNIPROMET DOO ČAČAK — KORISNIK: ${u.name || u.email}`, `${stamp}${tail}`, sections);
      }
    } else {
      const allCams: Cell[][] = [];
      for (const u of users as any[]) for (const c of usageUserDetail(u.key, f).cameras as any[]) {
        allCams.push([u.name || u.email, u.email, c.name, c.ip, c.location, c.recorder, fmtDur(c.single_sec), fmtDur(c.tab_sec), fmtDur(c.playback_sec), fmtDur(c.list_sec), fmtDur(c.seconds), c.sessions, link(c.id)]);
      }
      table('Kamere korisnika', 'KORIŠĆENJE KAMERA: KAMERE PO KORISNIKU', 'Korisnika', users.length,
        [{ header: 'Korisnik', width: 28 }, { header: 'E-pošta', width: 34 }, { header: 'Kamera', width: 30 }, { header: 'IP / Mrežni slot', width: 20 }, { header: 'Lokacija', width: 20 }, { header: 'Snimač', width: 22 }, NUM('Pojedinačno'), NUM('Monitoring tab'), NUM('Snimci'), NUM('Lista kamera'), { header: 'Ukupno', width: 16, center: true }, NUM('Sesija'), { header: 'Otvori u platformi', width: 20 }], allCams);
      const rows = usageSessionsForExport({ ...f, userKeys: users.map((u: any) => u.key) });
      table('Sesije', 'KORIŠĆENJE KAMERA: SESIJE', 'Sesija', rows.length, SESSION_COLS, rows.map(sessionRow));
    }
  } else {
    const cams = usageCameras(f).filter((c: any) => pick(c.id));
    const withTabs = cams.length <= MAX_TABS;
    const nameOf = new Map<string, string>();
    if (withTabs) cams.forEach((c: any) => nameOf.set(c.id, sheetName(c.name, `${c.name} ${c.ip}`)));
    const note = cams.length > MAX_TABS ? `   |   Zbog broja kamera (${cams.length} > ${MAX_TABS}) nisu pravljeni pojedinačni listovi` : '   |   Svaka kamera ima poseban list (klik na naziv)';
    addSheet(wb, logoId, 'Pregled', 'UNIPROMET DOO ČAČAK — KORIŠĆENJE KAMERA: PO KAMERI', `${stamp}   |   Kamera: ${cams.length}${tail}${note}`, [
      { header: 'Kamera', width: 30 }, { header: 'IP / Mrežni slot', width: 20 }, { header: 'Lokacija', width: 20 }, { header: 'Snimač', width: 22 },
      NUM('Pojedinačno'), NUM('Monitoring tab'), NUM('Snimci'), NUM('Lista kamera'), { header: 'Ukupno', width: 16, center: true }, NUM('Ukupno (min)'), NUM('Sesija'), NUM('Korisnika'), { header: 'Poslednje gledanje', width: 22 }, { header: 'Otvori u platformi', width: 20 }
    ], cams.map((c: any) => [
      nameOf.has(c.id) ? { text: c.name, link: tabLink(nameOf.get(c.id)!) } : c.name, c.ip, c.location, c.recorder,
      fmtDur(c.single_sec), fmtDur(c.tab_sec), fmtDur(c.playback_sec), fmtDur(c.list_sec), c.seconds ? fmtDur(c.seconds) : 'niko ne gleda', mins(c.seconds), c.sessions, c.users, tm(c.last_seen), link(c.id)
    ]));
    if (withTabs) {
      for (const c of cams as any[]) {
        const det = usageCameraDetail(c.id, f);
        const sess = usageSessionsForExport({ ...f, cameraIds: [c.id] });
        addEntitySheet(wb, logoId, nameOf.get(c.id)!, `UNIPROMET DOO ČAČAK — KAMERA: ${c.name}`, `${stamp}${tail}`, [
          { title: 'Podaci o kameri', cols: [{ header: 'Polje', width: 26 }, { header: 'Vrednost', width: 46 }], rows: [
            ['Kamera', c.name], ['IP / Mrežni slot', c.ip], ['Lokacija', c.location], ['Snimač', c.recorder], ['Ukupno gledanje', fmtDur(c.seconds)], ['Broj sesija', c.sessions], ['Broj korisnika', c.users], ['Otvori u platformi', link(c.id)]
          ] },
          { title: `Po danima: ${det.days.length}`, cols: [{ header: 'Dan', width: 14 }, { header: 'Ukupno', width: 16, center: true }, NUM('Sesija'), NUM('Korisnika')], rows: det.days.map((x: any) => [x.day, fmtDur(x.seconds), x.sessions, x.users]) },
          { title: `Korisnici: ${det.users.length}`, cols: [{ header: 'Korisnik', width: 28 }, { header: 'E-pošta', width: 34 }, NUM('Pojedinačno'), NUM('Monitoring tab'), NUM('Snimci'), NUM('Lista kamera'), { header: 'Ukupno', width: 16, center: true }, NUM('Sesija')],
            rows: det.users.map((u: any) => [u.name || u.email, u.email, fmtDur(u.single_sec), fmtDur(u.tab_sec), fmtDur(u.playback_sec), fmtDur(u.list_sec), fmtDur(u.seconds), u.sessions]) },
          { title: `Sesije: ${sess.length}`, cols: SESSION_COLS, rows: sess.map(sessionRow) }
        ]);
      }
    } else {
      const rows = usageSessionsForExport({ ...f, cameraIds: cams.map((c: any) => c.id) });
      table('Sesije', 'KORIŠĆENJE KAMERA: SESIJE', 'Sesija', rows.length, SESSION_COLS, rows.map(sessionRow));
    }
  }
  return wb;
}
