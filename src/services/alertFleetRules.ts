/**
 * ==========================================================================
 * UNIPROMET - KLJUČEVI PROBLEMA ŠTAMPAČA I FILTRIRANJE IZVEŠTAJA
 *
 * Jedan problem štampača = jedan ključ:
 *   toner:<štampač>:<naziv tonera>   (nizak toner, kolor toner na 0%)
 *   waste:<štampač>                  (otpadni kontejner treba zameniti / pun)
 *   err:<štampač>:<greška>           (greška štampača)
 * Dnevni izveštaj (07:20) i urgentni servis koriste iste ključeve, pa se isti problem
 * ne javlja dvaput u danu. Filtriranje vraća izveštaje istog oblika kao pre, samo sa
 * izabranim stavkama i ponovo izračunatim zbirovima.
 * ==========================================================================
 */
import type { FleetLowTonersResult, LowTonerDeviceItem, UrgentTonersCheckResult, UrgentPrinterIssue, UrgentZeroColorToner } from './snmpService';

export function tonerKey(printerId: string, tonerName: string | undefined): string {
  return `toner:${printerId}:${tonerName || 'Toner'}`;
}

export function wasteKey(printerId: string): string {
  return `waste:${printerId}`;
}

export function errorKey(printerId: string, error: string): string {
  return `err:${printerId}:${error}`;
}

/** Svi ključevi koje dnevni izveštaj (nizak toner, waste, greške) pokriva */
export function dailyKeys(fleet: FleetLowTonersResult): Set<string> {
  const keys = new Set<string>();
  for (const p of fleet.criticalPrinters || []) {
    for (const t of p.lowToners || []) keys.add(tonerKey(p.printerId, t.name));
    if (p.wasteTonerNeedsReplacement) keys.add(wasteKey(p.printerId));
    for (const e of p.errors || []) keys.add(errorKey(p.printerId, e));
  }
  return keys;
}

/** Ključevi urgentnog servisa (kolor 0%, pun waste, greške) */
export function urgentKeys(urgent: UrgentTonersCheckResult): Set<string> {
  const keys = new Set<string>();
  for (const u of urgent.urgentPrinters || []) {
    for (const t of u.zeroColorToners || []) keys.add(tonerKey(u.printerId, t.name));
    if (u.isWasteFull) keys.add(wasteKey(u.printerId));
    for (const e of u.errors || []) keys.add(errorKey(u.printerId, e));
  }
  return keys;
}

/** Filtrirani dnevni izveštaj: zadržava samo stavke čiji je ključ u `keep` */
export function filterFleetForReport(fleet: FleetLowTonersResult, keep: Set<string>): FleetLowTonersResult {
  const criticalPrinters: LowTonerDeviceItem[] = [];
  for (const p of fleet.criticalPrinters || []) {
    const lowToners = (p.lowToners || []).filter(t => keep.has(tonerKey(p.printerId, t.name)));
    const waste = !!p.wasteTonerNeedsReplacement && keep.has(wasteKey(p.printerId));
    const errors = (p.errors || []).filter(e => keep.has(errorKey(p.printerId, e)));
    if (lowToners.length === 0 && !waste && errors.length === 0) continue;

    criticalPrinters.push({
      ...p,
      lowToners,
      wasteTonerNeedsReplacement: waste,
      isWasteTonerFull: waste && !!p.isWasteTonerFull,
      isWasteTonerNearFull: waste && !!p.isWasteTonerNearFull,
      errors,
      hasHardwareError: errors.length > 0,
      onlyWasteToner: lowToners.length === 0 && waste && errors.length === 0,
      onlyHardwareError: lowToners.length === 0 && !waste && errors.length > 0
    });
  }

  return {
    ...fleet,
    totalLowTonerItems: criticalPrinters.reduce((n, p) => n + p.lowToners.length, 0),
    totalWasteAlerts: criticalPrinters.filter(p => p.wasteTonerNeedsReplacement).length,
    totalHardwareErrors: criticalPrinters.reduce((n, p) => n + p.errors.length, 0),
    printersWithOnlyWasteCount: criticalPrinters.filter(p => p.onlyWasteToner).length,
    printersWithHardwareErrorsCount: criticalPrinters.filter(p => p.hasHardwareError).length,
    affectedPrintersCount: criticalPrinters.length,
    criticalPrinters
  };
}

/** Filtrirani urgentni izveštaj: zadržava samo stavke čiji je ključ u `keep` */
export function filterUrgentForReport(urgent: UrgentTonersCheckResult, keep: Set<string>): UrgentTonersCheckResult {
  const urgentPrinters: UrgentPrinterIssue[] = [];
  for (const u of urgent.urgentPrinters || []) {
    const zeroColorToners: UrgentZeroColorToner[] = (u.zeroColorToners || []).filter(t => keep.has(tonerKey(u.printerId, t.name)));
    const isWasteFull = !!u.isWasteFull && keep.has(wasteKey(u.printerId));
    const errors = (u.errors || []).filter(e => keep.has(errorKey(u.printerId, e)));
    if (zeroColorToners.length === 0 && !isWasteFull && errors.length === 0) continue;

    const reasons: string[] = [];
    if (isWasteFull) reasons.push('Otpadni kontejner je PUN (hitna zamena)');
    if (zeroColorToners.length > 0) reasons.push(`Kolor toner je na 0% (${zeroColorToners.map(c => c.colorName).join(', ')})`);
    errors.forEach(err => reasons.push(`Greška štampača: ${err}`));

    urgentPrinters.push({
      ...u,
      isWasteFull,
      zeroColorToners,
      errors,
      hasHardwareError: errors.length > 0,
      reasons
    });
  }

  return {
    ...urgent,
    urgentPrintersCount: urgentPrinters.length,
    totalWasteFullCount: urgentPrinters.filter(u => u.isWasteFull).length,
    totalZeroColorTonersCount: urgentPrinters.reduce((n, u) => n + u.zeroColorToners.length, 0),
    totalHardwareErrorsCount: urgentPrinters.reduce((n, u) => n + u.errors.length, 0),
    urgentPrinters
  };
}
