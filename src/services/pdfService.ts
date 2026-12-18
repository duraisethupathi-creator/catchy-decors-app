import { defaultProfile, defaultTemplate } from '../services/settingsService';
import { profileToCompany } from '../constants/company';
import { quantityColumnLabel, getProduct, type ProductKey } from '../constants/products';
import { formatINR, formatDate } from '../utils/currency';
import { round2 } from '../utils/calculations';
import type { Quotation } from '../types/quotation';
import type { CompanyProfile, QuotationTemplate } from '../types/settings';

/** Editable company details embedded in a document. */
export interface BillCompany {
  name: string;
  tagline: string;
  addressLine1: string;
  addressLine2: string;
  addressLine3: string;
  addressLine4: string;
  phone: string;
  website: string;
  gstin: string;
}

/** Editable customer details embedded in a document. */
export interface BillCustomer {
  name: string;
  phone: string;
  address: string;
  site: string;
  gstin: string;
}

/** GST bill settings for one document. */
export interface GstBillSettings {
  enabled: boolean;
  percent: number;
  company: BillCompany;
  customer: BillCustomer;
  invoiceNumber: string;
}

/** Caller-supplied business profile + template (both optional → factory defaults). */
export interface DocContext {
  profile: CompanyProfile;
  template: QuotationTemplate;
  /** Optional base64 data URI of the user's uploaded logo, printed in the header. */
  logoDataUri?: string;
}

function resolve(ctx?: Partial<DocContext>): DocContext {
  return {
    profile: { ...defaultProfile(), ...(ctx?.profile ?? {}) },
    template: { ...defaultTemplate(), ...(ctx?.template ?? {}) },
    logoDataUri: ctx?.logoDataUri ?? '',
  };
}

function serialNumbers(items: { product_type: string }[]): string[] {
  const counters: Record<string, number> = {};
  return items.map((it) => {
    counters[it.product_type] = (counters[it.product_type] ?? 0) + 1;
    return String(counters[it.product_type]);
  });
}

/** Turn a free-text name into a filesystem-safe token. */
export function sanitizeFileToken(name: string | undefined | null): string {
  const raw = String(name ?? '').trim();
  const safe = raw
    .replace(/[^a-zA-Z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return safe || 'Customer';
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nl2br(s: string): string {
  return esc(s).replace(/\n/g, '<br/>');
}

function isVelcroMosquitoNet(it: { product_type: string; type?: string }): boolean {
  return it.product_type === 'mosquito_net' && String(it.type || '').trim().toLowerCase() === 'velcro net';
}

function itemGstRate(it: { product_type: string; type?: string; gst_percent?: number }, defaultRate: number): number {
  return isVelcroMosquitoNet(it) ? 0 : Number(it.gst_percent ?? defaultRate);
}

function mosquitoDescription(it: { product_type: string; fabric_type?: string }): string {
  if (it.product_type !== 'mosquito_net') return '';
  try {
    const m = JSON.parse(it.fabric_type || '');
    if (m?.__mosquitoMeta !== 1) return '';
    return [m.description, m.frameColor ? `Frame: ${m.frameColor}` : '', m.openMethod ? `Open: ${m.openMethod}` : '', m.leftOpenCount ? `Left open count: ${m.leftOpenCount}` : '', m.rightOpenCount ? `Right open count: ${m.rightOpenCount}` : '', m.doorSplitCount ? `Door split: ${m.doorSplitCount}` : '', Number(m.additionalSqft) > 0 ? `Additional: ${m.additionalSqft} sq.ft` : ''].filter(Boolean).map((v) => esc(String(v))).join('<br/>');
  } catch { return ''; }
}

/**
 * Build the printable HTML for a quotation or tax invoice.
 *
 * All branding, numbering, column visibility, tax fields and free text come from
 * `ctx` (Settings → Business Profile / Quotation Template). Everything is
 * optional: omitting it reproduces the original factory layout.
 */
export function buildQuotationHtml(
  q: Quotation,
  gst?: GstBillSettings | null,
  ctx?: Partial<DocContext>,
  documentKind: 'quotation' | 'bill' = 'quotation'
): string {
  const { profile, template } = resolve(ctx);
  const co = profileToCompany(profile);
  const isGst = !!gst?.enabled;
  const sym = template.currencySymbol || '\u20B9';

  const money = (v: number) => `${sym}${formatINR(v, false)}`;

  const company: BillCompany = {
    name: gst?.company?.name || co.name,
    tagline: gst?.company?.tagline || co.tagline,
    addressLine1: gst?.company?.addressLine1 || co.addressLine1,
    addressLine2: gst?.company?.addressLine2 || co.addressLine2,
    addressLine3: gst?.company?.addressLine3 || co.addressLine3,
    addressLine4: gst?.company?.addressLine4 || co.addressLine4,
    phone: gst?.company?.phone || co.phone,
    website: gst?.company?.website || co.website,
    gstin: gst?.company?.gstin || co.gstin || template.gstin,
  };

  const customer: BillCustomer = {
    name: gst?.customer?.name || q.customer_name || '',
    phone: gst?.customer?.phone || q.customer_phone || '',
    address: gst?.customer?.address || '',
    site: gst?.customer?.site || q.site_location || '-',
    gstin: gst?.customer?.gstin || '',
  };

  const items = q.items ?? [];
  const accessories = q.accessories ?? [];
  const charges = (q.charges ?? []).filter((c) => c.description !== 'Discount');
  const serials = serialNumbers(items);
  const accent = template.accentColor || '#FF7A00';
  const tOpt = (v: string | undefined) => (v ?? '').trim() || '-';
  const sOpt = (v: string | undefined, fb: string) => ((v ?? '').trim() ? (v as string).trim() : fb);
  const fabricCell = (it: { product_type: string; fabric_type?: string; fabric_area?: number; lining_type?: string; lining_fabric?: string }) => {
    // Mosquito-net configuration is customer-visible: retain frame colour,
    // opening method, left/right opening counts and door split count.
    const main = (it.fabric_type ?? '').trim();
    const lining = (it.lining_type ?? '').trim();
    const liningFabric = (it.lining_fabric ?? '').trim();
    const mosquitoInfo = it.product_type === 'mosquito_net' ? mosquitoDescription(it) : '';
    const mainHtml = it.product_type === 'mosquito_net'
      ? mosquitoInfo
      : main
        ? (it.product_type === 'blinds' || it.product_type === 'headboard' ? esc(main) : `Main: ${esc(main)}`)
        : '';
    const liningInfo = lining ? `Lining: ${esc(lining)}${liningFabric ? ` — ${esc(liningFabric)}` : ''} (charged separately below)` : '';
    const headboardFabric = it.product_type === 'headboard' && Number((it as any).fabric_quantity_mtr) > 0
      ? `Fabric required: ${Number((it as any).fabric_quantity_mtr)} mtr`
      : '';
    const details = [mainHtml, liningInfo, it.fabric_area ? `${it.fabric_area} sq.ft` : '', headboardFabric].filter(Boolean);
    return details.length ? details.join('<br/>') : '-';
  };
  const productStartCols = (template.showSerialColumn ? 1 : 0) + (template.showAreaColumn ? 1 : 0);
  // Other Charges is an independent four-column table. Keeping its colspan
  // tied to product-column toggles made the header/body widths drift.
  const chargeDescriptionColSpan = 1;

  /* ---------- product table, honouring the column toggles ---------- */
  // Customer quotations intentionally omit physical measurements (width/height).
  // Keep quantity, product specifications, rates and totals visible. Bills retain
  // the existing template column preferences.
  const showMeasurementColumns = documentKind !== 'quotation';
  const head: string[] = [];
  if (template.showSerialColumn) head.push('S.No');
  if (template.showAreaColumn) head.push('Area Name');
  head.push('Product');
  if (template.showTypeColumn) head.push('Type');
  if (template.showFabricColumn) head.push('Fabric Details');
  if (showMeasurementColumns && template.showWidthColumn) head.push('Width');
  if (showMeasurementColumns && template.showHeightColumn) head.push('Height');
  head.push('Qty (mtr / sq.ft)');
  head.push('Price');
  head.push('Total');
  const cols = head.length;

  const productRows = items.length
    ? items
        .map((it, i) => {
          const cells: string[] = [];
          if (template.showSerialColumn) cells.push(`<td>${serials[i]}</td>`);
          if (template.showAreaColumn) cells.push(`<td style="text-align:left">${esc(it.area_name)}</td>`);
          cells.push(`<td style="text-align:left">${esc(getProduct(it.product_type).name)}</td>`);
          if (template.showTypeColumn) cells.push(`<td style="text-align:left">${it.product_type === 'headboard' ? '' : esc(tOpt(it.type))}</td>`);
          if (template.showFabricColumn) cells.push(`<td style="text-align:left">${fabricCell(it)}</td>`);
          if (showMeasurementColumns && template.showWidthColumn) cells.push(`<td>${it.width || '-'}</td>`);
          if (showMeasurementColumns && template.showHeightColumn) cells.push(`<td>${it.height || '-'}</td>`);
          cells.push(`<td>${it.quantity} <small>${esc(getProduct(it.product_type).qtyUnit)}</small></td>`);
          cells.push(`<td>${money(it.price)}</td>`);
          cells.push(`<td>${money(it.total)}</td>`);
          return `<tr>${cells.join('')}</tr>`;
        })
        .join('')
    : `<tr><td colspan="${cols}" class="empty">No products</td></tr>`;
  
  // Customer-facing product-wise price split for Curtains and Mosquito Nets.
  // Average rate is weighted by measured quantity; totals reconcile to subtotal.
  const productWiseSummary = documentKind === 'quotation' ? (['curtains', 'mosquito_net'] as const)
    .map((key) => {
      const group = items.filter((it) => it.product_type === key);
      const quantity = round2(group.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0));
      const total = round2(group.reduce((sum, it) => sum + (Number(it.total) || 0), 0));
      return { label: key === 'curtains' ? 'Curtains' : 'Mosquito Net', unit: getProduct(key).qtyUnit, quantity, rate: quantity > 0 ? round2(total / quantity) : 0, total };
    }).filter((row) => row.quantity > 0 || row.total > 0) : [];
  const productWiseSummaryHtml = productWiseSummary.length ? `<div class="sect">PRODUCT-WISE RATE SUMMARY</div>
    <table class="rate-summary"><tr><th style="text-align:left">Product</th><th>Quantity</th><th>Average Rate</th><th>Total Amount</th></tr>
    ${productWiseSummary.map((row) => `<tr><td style="text-align:left;font-weight:600">${row.label}</td><td>${row.quantity} ${esc(row.unit)}</td><td>${money(row.rate)} / ${esc(row.unit)}</td><td class="rate-total">${money(row.total)}</td></tr>`).join('')}
    </table>` : '';

  // Customer quotation groups track rows by track variant, instead of
  // exposing room-by-room track entries. Common Wooden Track is one combined
  // running-foot line; every other track variant gets its own combined line.
  const quotationAccessories = (() => {
    if (documentKind !== 'quotation') return accessories;
    const groups = new Map<string, { label: string; quantity: number; total: number }>();
    for (const a of accessories) {
      const enteredName = String(a.track_type || 'Accessory').trim() || 'Accessory';
      // Treat common wooden-track naming variations as one customer-facing type.
      const label = /wooden/i.test(enteredName) ? 'Common Wooden Track' : enteredName;
      const key = label.toLocaleLowerCase();
      const current = groups.get(key) ?? { label, quantity: 0, total: 0 };
      current.quantity += Number(a.quantity) || 0;
      current.total += Number(a.total) || 0;
      groups.set(key, current);
    }
    return [...groups.entries()].map(([key, value]) => ({
      id: `quotation-track-${key.replace(/[^a-z0-9]+/g, '-')}`,
      area_name: '',
      track_type: value.label,
      width: 0,
      quantity: round2(value.quantity),
      price: value.quantity > 0 ? round2(value.total / value.quantity) : 0,
      total: round2(value.total),
    }));
  })();

  const accRows = quotationAccessories.length
    ? quotationAccessories
        .map((a, i) => {
          const cells: string[] = [];
          if (template.showSerialColumn) cells.push(`<td>${i + 1}</td>`);
          if (documentKind !== 'quotation' && template.showAreaColumn) cells.push(`<td style="text-align:left">${esc(a.area_name)}</td>`);
          cells.push(`<td style="text-align:left">${esc(tOpt(a.track_type))}</td>`);
          // Track widths are converted to running feet in quantity; customer
          // quotations therefore show the aggregated R.ft quantity, not width.
          if (showMeasurementColumns && template.showWidthColumn) cells.push(`<td>${a.width || '-'}</td>`);
          cells.push(`<td>${a.quantity} <small>R.ft</small></td>`);
          cells.push(`<td>${money(a.price)} <small>/ R.ft</small></td>`);
          cells.push(`<td>${money(a.total)}</td>`);
          return `<tr>${cells.join('')}</tr>`;
        })
        .join('')
    : '';

  // Combine room-wise lining charge records into one customer-facing line
  // per lining type. Keep the exact aggregate quantity and total; derive the
  // effective per-metre rate from total / metres so the arithmetic reconciles.
  const customerCharges = (() => {
    if (documentKind !== 'quotation') return charges;
    const liningGroups: Record<string, { quantity: number; total: number }> = {};
    const ordinary = charges.filter((charge) => {
      const match = String(charge.description || '').match(/^(Blackout Lining|Semi Lining)\s*-/i);
      if (!match) return true;
      const key = /^blackout/i.test(match[1]) ? 'Blackout Lining' : 'Semi Lining';
      const group = liningGroups[key] ?? { quantity: 0, total: 0 };
      group.quantity += Number(charge.quantity) || 0;
      group.total += Number(charge.total) || 0;
      liningGroups[key] = group;
      return false;
    });
    const grouped = ['Semi Lining', 'Blackout Lining'].flatMap((name) => {
      const group = liningGroups[name];
      if (!group || group.quantity <= 0) return [];
      return [{ description: name, quantity: round2(group.quantity), price: round2(group.total / group.quantity), total: round2(group.total) }];
    });
    return [...ordinary, ...grouped];
  })();

  const chargeRows = customerCharges
    .map(
      (c) => {
        const isLining = documentKind === 'quotation' && /^(Blackout Lining|Semi Lining)$/i.test(c.description.trim());
        return `<tr>
      <td style="text-align:left">${esc(c.description)}</td>
      <td>${c.quantity}${isLining ? ' mtr' : ''}</td>
      <td>${money(c.price)}${isLining ? ' / mtr' : ''}</td>
      <td>${money(c.total)}</td>
    </tr>`;
      }
    )
    .join('');

  /* ---------- totals ---------- */
  const taxable = round2(q.subtotal + q.accessories_total + (q.other_charges ?? 0) - q.discount);
  const gstPercent = isGst ? Number(gst?.percent ?? template.gstPercent ?? 0) : 0;
  const itemGstAmount = isGst ? round2(items.reduce((sum, it) => sum + ((it.total || 0) * itemGstRate(it, gstPercent)) / 100, 0)) : 0;
  const nonItemTaxable = round2(q.accessories_total + (q.other_charges ?? 0) - q.discount);
  const gstAmount = isGst ? round2(itemGstAmount + (nonItemTaxable * gstPercent) / 100) : 0;
  const grand = isGst ? round2(taxable + gstAmount) : q.grand_total;
  const invoiceNumber = gst?.invoiceNumber?.trim() || `INV-${q.quotation_number}`;

  const docTitle = isGst ? template.invoiceTitle || 'TAX INVOICE' : documentKind === 'bill' ? 'BILL (WITHOUT GST)' : template.quotationTitle || 'QUOTATION';
  const docNumber = isGst ? invoiceNumber : q.quotation_number;

  const hasSeparateLining = items.some((it) => Boolean((it.lining_type ?? '').trim()));
  const unitNote =
    template.showUnitInQty && items.length
      ? `<div class="note-line">Quantity units are shown beside each product quantity.${hasSeparateLining ? ' Lining charges are listed separately under Other Charges.' : ''}</div>`
      : hasSeparateLining ? '<div class="note-line">Lining charges are listed separately under Other Charges.</div>' : '';

  const bankBlock =
    template.showBankDetails && (co.bankName || co.upiId)
      ? `<div class="aside">
    <div class="aside-title">Payment Details</div>
    ${co.bankName ? `<div>Bank: <b>${esc(co.bankName)}</b></div>` : ''}
    ${co.bankAccount ? `<div>A/C No: <b>${esc(co.bankAccount)}</b></div>` : ''}
    ${co.bankIfsc ? `<div>IFSC: <b>${esc(co.bankIfsc)}</b></div>` : ''}
    ${co.upiId ? `<div>UPI: <b>${esc(co.upiId)}</b></div>` : ''}
  </div>`
      : '';

  const gstinLine =
    template.showGstin && company.gstin ? `<div class="gstin">GSTIN: ${esc(company.gstin)}</div>` : '';

  const thanks = (template.thankYouNote || 'Thank you for choosing {COMPANY}!').replace(
    /\{COMPANY\}/g,
    co.name
  );

  const signatureBlockContent = template.showSignature
    ? `<div class="sign"><div class="sign-line"></div><div class="sign-label">${esc(
        template.signatureLabel || 'Authorised Signatory'
      )}</div><div class="sign-sub">For ${esc(co.name)}</div></div>`
    : '';

  // The caller's resolved context may contain the bundled default logo even when
  // no custom logo was selected. Use that resolved value so PDFs never silently
  // lose the Catchy Decors logo.
  const resolvedLogoUri = resolve(ctx).logoDataUri;
  const logoBlock = !template.showLogo
    ? ''
    : resolvedLogoUri
      ? `<img class="logo-img" src="${esc(resolvedLogoUri)}" alt="Catchy Decors logo" />`
      : '<div class="logo-fallback">CD</div>';

  const referencePhotos = q.reference_photos ?? [];
  const referenceGroups: typeof referencePhotos[] = [];
  for (let i = 0; i < referencePhotos.length; i += 4) referenceGroups.push(referencePhotos.slice(i, i + 4));
  const referencePages = documentKind === 'quotation' && referenceGroups.length > 0
    ? referenceGroups.map((group, pageIndex) => `<section style="page-break-before:always;height:297mm;padding:12mm 14mm 10mm;overflow:hidden">
      <div style="font-size:17px;font-weight:bold;color:#101D4A;margin-bottom:7mm">Material References <span style="font-size:10px;color:#6B7390">· ${esc(q.quotation_number)} · Page ${pageIndex + 1}</span></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;gap:7mm;height:252mm">
        ${group.map((photo) => `<div style="border:1px solid #E1E5EC;border-radius:10px;padding:4mm;display:flex;flex-direction:column;min-height:0;overflow:hidden">
          <div style="font-size:12px;font-weight:bold;color:#101D4A;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(photo.area_name || 'Area')}</div>
          <div style="font-size:9px;color:#6B7390;margin:2px 0 3mm;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(photo.label || 'Material / Track')}</div>
          <img src="${esc(photo.data_uri || '')}" style="width:100%;height:100%;min-height:0;object-fit:contain;border-radius:7px;background:#F8F9FC"/>
        </div>`).join('')}
      </div>
    </section>`).join('')
    : '';

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8" /><style>
  @page { size: A4; margin: 0; }
  * { margin: 0; padding: 0; box-sizing: border-box; -webkit-print-color-adjust: exact; }
  body { font-family: 'DejaVuSans', sans-serif; color: #1a2440; font-size: 11px; }
  .header { background: #101D4A; color: #fff; padding: 20px 28px; display: flex; justify-content: space-between; align-items: flex-start; }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand-name { font-size: 22px; font-weight: bold; letter-spacing: 1px; color: #FFFFFF; }
  .brand-tag { font-size: 9px; color: ${esc(accent)}; letter-spacing: 2px; text-transform: uppercase; margin-top: 3px; }
  .co-info { text-align: right; font-size: 9.5px; line-height: 1.6; color: #E8ECF5; }
  .accent { height: 5px; background: ${esc(accent)}; }
  .meta { display: flex; justify-content: space-between; padding: 16px 28px 4px; }
  .q-title { font-size: 17px; font-weight: bold; color: #101D4A; }
  .q-num { font-size: 12px; color: ${esc(accent)}; font-weight: bold; margin-top: 3px; }
  .cust { text-align: right; font-size: 10.5px; line-height: 1.65; }
  .cust .label { color: #6B7390; }
  .cust .name { font-weight: 600; color: #101D4A; font-size: 12px; }
  .sect { padding: 10px 28px 2px; font-size: 12px; font-weight: 600; color: #101D4A; letter-spacing: 0.5px; }
  table { width: calc(100% - 56px); margin: 6px 28px; border-collapse: collapse; }
  th { background: #101D4A; color: #fff; padding: 7px 6px; font-size: 10px; text-align: center; }
  td { padding: 6px; border-bottom: 1px solid #E5E8EF; text-align: center; font-size: 10.5px; font-weight: 500; }
  tr:nth-child(even) td { background: #F8F9FC; }
  th { font-weight: 600; }
  .rate-summary { margin-top: 4px; }
  .rate-summary th { background: #E9EDF6; color: #101D4A; font-weight: 600; }
  .rate-summary td { font-weight: 500; }
  .rate-summary .rate-total { color: #101D4A; font-weight: 600; }
  .accessories-table { table-layout: fixed; }\n  .accessories-table th:nth-child(1) { width: 7%; }\n  .accessories-table th:nth-child(2) { width: 19%; }\n  .accessories-table th:nth-child(3) { width: 28%; }\n  .accessories-table td { vertical-align: middle; }\n  .empty { color: #6B7390; font-style: italic; padding: 12px; }
  .discount td { color: #1DB954; font-weight: bold; background: #F0FBF4 !important; }
  .totals { width: calc(100% - 56px); margin: 8px 28px 0; border-collapse: collapse; }
  .totals td { border: none; padding: 4px 8px; font-size: 11px; }
  .totals .lbl { text-align: right; color: #59627A; font-weight: 500; }
  .totals .val { text-align: right; font-weight: 600; color: #101D4A; width: 130px; }
  .grand td { border-top: 2px solid #101D4A; padding: 10px 8px; font-size: 15px; font-weight: bold; color: #ED1C24; }
  .grand .lbl { color: #101D4A; }
  .gst-box, .aside { margin: 10px 28px; padding: 10px 14px; background: #FFFBEC; border: 1px solid ${esc(
    accent
  )}; border-radius: 10px; font-size: 11px; }
  .aside { background: #F3F6FC; border-color: #D7DCE5; }
  .aside-title { font-weight: bold; color: #101D4A; margin-bottom: 4px; }
  .gst-box .row { display:flex; justify-content:space-between; padding:2px 0; }
  .gst-box .row b { color: #101D4A; }
  .note-line { font-size: 10px; color: #6B7390; margin: 2px 28px 0; }
  .gstin { font-size: 9.5px; color: #6B7390; margin-top:2px; }
  .terms { margin: 12px 28px 0; font-size: 9.5px; color: #4A5270; line-height: 1.6; }
  .terms b { color: #101D4A; }
  .sign { margin: 26px 28px 0; text-align: right; }
  .sign-line { border-bottom: 1px solid #101D4A; width: 160px; margin-left: auto; margin-bottom: 4px; }
  .sign-label { font-size: 10px; font-weight: bold; color: #101D4A; }
  .sign-sub { font-size: 9px; color: #6B7390; }
  .footer { margin-top: 22px; padding: 14px 28px; background: #F6F7F9; font-size: 9px; color: #6B7390; text-align: center; line-height: 1.6; }
  .thanks { text-align: center; padding: 14px; font-size: 11px; color: #101D4A; font-weight: bold; letter-spacing: 0.5px; }
  .logo-wrap { width: 52px; height: 52px; border-radius: 10px; background: #fff; display: flex; align-items: center; justify-content: center; font-weight:bold; color:#101D4A; font-size: 17px; }
  .logo-img { width: 62px; height: 52px; object-fit: contain; border-radius: 8px; background: #fff; padding: 3px; }
  .logo-fallback { width: 52px; height: 52px; border-radius: 8px; background: #fff; display:flex; align-items:center; justify-content:center; color:#101D4A; font-size:17px; font-weight:bold; }
  .drawer { position: relative; padding-bottom: 0; }
  .sign-bottom { position: static; margin: 8px 28px 0; }
  .sign-bottom .sign { margin: 0 0 0 auto; text-align: right; }
  .sign-bottom .sign-line { margin-left: auto; }
  tr, .terms, .totals, .sign, .thanks, .footer { page-break-inside: avoid; }
  td { vertical-align: top; }
  small { font-size: 9px; color: #58617a; }
</style></head>
<body>
  <div class="drawer">
  <div class="header">
    <div class="brand">
      ${logoBlock}
      <div>
        <div class="brand-name">${esc(company.name)}</div>
        <div class="brand-tag">${esc(company.tagline)}</div>
      </div>
    </div>
    <div class="co-info">
      ${esc(company.addressLine1)}<br/>${esc(company.addressLine2)}<br/>${esc(company.addressLine3)}<br/>${esc(company.addressLine4)}<br/>
      Phone: ${esc(company.phone)}${co.altPhone ? ` / ${esc(co.altPhone)}` : ''}<br/>${esc(company.website)}
      ${co.email ? `<br/>${esc(co.email)}` : ''}
      ${gstinLine}
    </div>
  </div>
  <div class="accent"></div>

  <div class="meta">
    <div>
      <div class="q-title">${esc(docTitle)}</div>
      <div class="q-num">${esc(docNumber)}</div>
      <div style="font-size:10px;color:#6B7390;margin-top:3px">Date: ${formatDate(q.quotation_date)}</div>
      <div style="font-size:10px;color:#6B7390">Valid for: ${template.validityDays} days</div>
      ${isGst ? `<div style="font-size:10px;color:#6B7390">Quotation Ref: ${esc(q.quotation_number)}</div>` : ''}
    </div>
    <div class="cust">
      <div class="name">${esc(customer.name)}</div>
      <div>Phone: ${esc(customer.phone)}</div>
      ${customer.address ? `<div class="label">Addr: ${esc(customer.address)}</div>` : ''}
      <div class="label">Site: ${esc(customer.site)}</div>
      ${customer.gstin ? `<div class="label">GSTIN: ${esc(customer.gstin)}</div>` : ''}
    </div>
  </div>

  <div class="sect">PRODUCTS</div>
  <table>
    <tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>
    ${productRows}
  </table>
  ${productWiseSummaryHtml}
  ${
    accRows
      ? `<div class="sect">ACCESSORIES</div>
  <table>
    <tr>${[
      template.showSerialColumn ? '<th>S.No</th>' : '',
      documentKind !== 'quotation' && template.showAreaColumn ? '<th>Area Name</th>' : '',
      '<th>Track Type</th>',
      showMeasurementColumns && template.showWidthColumn ? '<th>Width</th>' : '',
      '<th>Qty / R.ft</th>',
      '<th>Price</th>',
      '<th>Total</th>',
    ]
      .filter(Boolean)
      .join('')}</tr>
    ${accRows}
  </table>`
      : ''
  }
  ${
    chargeRows
      ? `<div class="sect">OTHER CHARGES</div>
  <table>
    <tr><th style="width:55%;text-align:left">Description</th><th style="width:12%">Quantity</th><th style="width:15%">Price</th><th style="width:18%">Total</th></tr>
    ${chargeRows}
  </table>`
      : ''
  }

  <table class="totals">
    <tr><td class="lbl">Products Subtotal</td><td class="val">${money(q.subtotal)}</td></tr>
    <tr><td class="lbl">Accessories Total</td><td class="val">${money(q.accessories_total)}</td></tr>
    <tr><td class="lbl">${esc(sOpt(q.charges_label, 'Other Charges'))}</td><td class="val">${money(round2(q.other_charges))}</td></tr>
    ${q.discount > 0 ? `<tr><td class="lbl">${esc(sOpt(q.discount_label, 'Discount'))}</td><td class="val">- ${money(q.discount)}</td></tr>` : ''}
    ${isGst ? `<tr><td class="lbl">Taxable Value</td><td class="val">${money(taxable)}</td></tr>` : ''}
    ${
      isGst
        ? `<tr><td class="lbl">${esc(template.taxLabel || 'GST')} (item-wise; default ${gstPercent}%)</td><td class="val">${money(
            gstAmount
          )}</td></tr>`
        : ''
    }
    <tr class="grand"><td class="lbl">${isGst ? 'INVOICE TOTAL' : 'GRAND TOTAL'}</td><td class="val">${money(
      grand
    )}</td></tr>
  </table>

  ${unitNote}

  ${bankBlock}

  ${
    isGst
      ? `<div class="gst-box">
    <div class="row"><b>Tax Summary</b></div>
    ${template.hsnCode ? `<div class="row"><span>HSN/SAC</span><span>${esc(template.hsnCode)}</span></div>` : ''}
    <div class="row"><span>Rate</span><span>Item-wise (default ${esc(String(gstPercent))}%)</span></div>
    <div class="row"><span>Tax amount on Taxable Value</span><span>${money(gstAmount)}</span></div>
  </div>`
      : ''
  }

  ${
    template.terms || template.notes
      ? `<div class="terms">
    ${template.terms ? `<b>Terms &amp; Conditions</b><br/>${nl2br(template.terms)}` : ''}
    ${template.notes ? `<br/><b>Notes</b><br/>${nl2br(template.notes)}` : ''}
  </div>`
      : ''
  }

  <div class="sign-bottom">${signatureBlockContent}</div>
  <div class="thanks">${esc(thanks)}</div>
  <div class="footer">
    ${esc(template.footerNote || '')}<br/>
    ${esc(co.name)} &bull; ${esc(company.phone)} &bull; ${esc(company.website)}
    ${company.gstin ? ` &bull; GSTIN ${esc(company.gstin)}` : ''}
  </div>
</div>${referencePages}</body></html>`;
}

export function buildStandardQuotationHtml(q: Quotation, ctx?: Partial<DocContext>): string {
  return buildQuotationHtml(q, null, ctx);
}

/** Customer bill generated from quotation values without any GST calculation. */
export function buildNonGstBillHtml(q: Quotation, ctx?: Partial<DocContext>): string {
  return buildQuotationHtml(q, null, ctx, 'bill');
}

export function buildGstBillHtml(
  q: Quotation,
  gst: GstBillSettings,
  ctx?: Partial<DocContext>
): string {
  const { profile, template, logoDataUri } = resolve(ctx);
  const co = profileToCompany(profile);
  const company = { ...co, ...(gst.company ?? {}) };
  const customer = {
    name: gst.customer?.name || q.customer_name || '',
    phone: gst.customer?.phone || q.customer_phone || '',
    address: gst.customer?.address || '',
    site: gst.customer?.site || q.site_location || '',
    gstin: gst.customer?.gstin || '',
  };
  const sym = template.currencySymbol || '\u20B9';
  const money = (v: number) => `${sym}${formatINR(round2(v), false)}`;
  const defaultRate = Number(gst.percent ?? template.gstPercent ?? 0);
  const items = q.items ?? [];
  const accessories = q.accessories ?? [];

  const productRows = items.map((it, i) => {
    const taxable = round2(Number(it.total || 0));
    const rate = itemGstRate(it, defaultRate);
    const tax = round2((taxable * rate) / 100);
    return `<tr><td>${i + 1}</td><td class="left">${esc(getProduct(it.product_type).name)}${it.type ? ` - ${esc(it.type)}` : ''}${it.product_type === 'mosquito_net' && mosquitoDescription(it) ? `<br/><small>${mosquitoDescription(it)}</small>` : ''}</td><td>${esc(template.hsnCode || '-')}</td><td>${it.quantity}</td><td>${money(it.price)}</td><td>${money(taxable)}</td><td>${rate}%</td><td>${money(tax)}</td><td>${money(taxable + tax)}</td></tr>`;
  }).join('');

  const accessoryRows = accessories.map((a, i) => {
    const taxable = round2(Number(a.total || 0));
    const rate = Number(a.gst_percent ?? defaultRate);
    const tax = round2((taxable * rate) / 100);
    return `<tr><td>${items.length + i + 1}</td><td class="left">${esc(a.track_type || 'Accessory')}</td><td>${esc(template.hsnCode || '-')}</td><td>${a.quantity}</td><td>${money(a.price)}</td><td>${money(taxable)}</td><td>${rate}%</td><td>${money(tax)}</td><td>${money(taxable + tax)}</td></tr>`;
  }).join('');

  // Show saved fitting, stitching, transport and custom charges as invoice line items.
  // Discount remains a separate deduction in the totals section.
  const chargeRows = (q.charges ?? [])
    .filter((charge) => !/discount|rebate/i.test(String(charge.description || '')))
    .map((charge, i) => {
      const taxable = round2(Number(charge.total || 0));
      const quantity = Number(charge.quantity || 0);
      const rate = Number(charge.price ?? 0);
      const tax = round2((taxable * defaultRate) / 100);
      return `<tr><td>${items.length + accessories.length + i + 1}</td><td class="left">${esc(charge.description || 'Other Charges')}</td><td>${esc(template.hsnCode || '-')}</td><td>${quantity}</td><td>${money(rate)}</td><td>${money(taxable)}</td><td>${defaultRate}%</td><td>${money(tax)}</td><td>${money(taxable + tax)}</td></tr>`;
    }).join('');
  const productRowsTaxable = round2(items.reduce((s, it) => s + Number(it.total || 0), 0));
  const productTaxable = round2(Number(q.subtotal ?? productRowsTaxable));
  const productAdjustment = round2(productTaxable - productRowsTaxable);
  const itemProductTax = round2(items.reduce((s, it) => s + Number(it.total || 0) * itemGstRate(it, defaultRate) / 100, 0));
  // Preserve item-wise GST rates and add a visible reconciliation row for any
  // saved subtotal that is not represented by the currently available item rows.
  const productTax = round2(itemProductTax + (productAdjustment * defaultRate) / 100);
  const accessoryRowsTaxable = round2(accessories.reduce((s, a) => s + Number(a.total || 0), 0));
  const accessoryTaxable = round2(Number(q.accessories_total ?? accessoryRowsTaxable));
  const accessoryAdjustment = round2(accessoryTaxable - accessoryRowsTaxable);
  const otherTaxable = round2(Number(q.other_charges || 0));
  const discount = round2(Number(q.discount || 0));
  const taxable = round2(productTaxable + accessoryTaxable + otherTaxable - discount);
  const itemAccessoryTax = round2(accessories.reduce((s, a) => s + Number(a.total || 0) * Number(a.gst_percent ?? defaultRate) / 100, 0));
  const accessoryTax = round2(itemAccessoryTax + (accessoryAdjustment * defaultRate) / 100);
  // Transport, fitting/labour, stitching and additional charges follow the
  // mosquito-net GST treatment. If this quotation contains only Velcro Net,
  // those service charges are not taxed; every other mosquito-net type is taxed.
  const onlyVelcroMosquitoNet =
    items.length > 0 &&
    items.every((it) => it.product_type === 'mosquito_net' && isVelcroMosquitoNet(it));
  const otherTax = onlyVelcroMosquitoNet
    ? 0
    : round2(((otherTaxable - discount) * defaultRate) / 100);
  const totalTax = round2(productTax + accessoryTax + otherTax);
  const cgst = round2(totalTax / 2);
  const sgst = round2(totalTax - cgst);
  const grand = round2(taxable + totalTax);
  // Make legacy/unitemized saved amounts visible in the invoice item table so
  // its line items reconcile with the saved quotation totals.
  const adjustmentRows = [
    productAdjustment !== 0 ? { description: 'Product subtotal adjustment', amount: productAdjustment } : null,
    accessoryAdjustment !== 0 ? { description: 'Accessory subtotal adjustment', amount: accessoryAdjustment } : null,
  ].filter((row): row is { description: string; amount: number } => row !== null)
    .map((row, i) => {
      const tax = round2(row.amount * defaultRate / 100);
      return `<tr><td>${items.length + accessories.length + i + 1}</td><td class="left">${row.description}</td><td>${esc(template.hsnCode || '-')}</td><td>1</td><td>${money(row.amount)}</td><td>${money(row.amount)}</td><td>${defaultRate}%</td><td>${money(tax)}</td><td>${money(row.amount + tax)}</td></tr>`;
    }).join('');
  const discountRow = discount > 0
    ? (() => {
        const discountRate = onlyVelcroMosquitoNet ? 0 : defaultRate;
        const tax = round2((-discount * discountRate) / 100);
        return `<tr><td>${items.length + accessories.length + 90}</td><td class="left">Discount</td><td>${esc(template.hsnCode || '-')}</td><td>1</td><td>${money(-discount)}</td><td>${money(-discount)}</td><td>${discountRate}%</td><td>${money(tax)}</td><td>${money(-discount + tax)}</td></tr>`;
      })()
    : '';
  const invoiceNo = gst.invoiceNumber?.trim() || `INV-${q.quotation_number}`;
  const logo = template.showLogo && logoDataUri ? `<img class="logo" src="${esc(logoDataUri)}" />` : '';

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><style>
  @page{size:A4;margin:0}*{box-sizing:border-box}body{font-family:Arial,sans-serif;color:#17213d;font-size:10px;margin:0}
  .head{background:#101D4A;color:#fff;padding:18px 24px;display:flex;justify-content:space-between}.brand{display:flex;gap:12px;align-items:center}.logo{width:58px;height:58px;object-fit:contain;background:#fff;border-radius:8px;padding:3px}
  h1{font-size:21px;margin:0}.tag{color:#f3b21a;font-size:9px;margin-top:4px}.co{text-align:right;line-height:1.55}.title{text-align:center;font-size:18px;font-weight:700;padding:12px;border-bottom:2px solid #101D4A}
  .info{display:flex;justify-content:space-between;padding:12px 24px;line-height:1.6}.box{width:48%}.label{color:#69718a}.strong{font-weight:700}
  table{width:calc(100% - 48px);margin:8px 24px;border-collapse:collapse}th{background:#101D4A;color:#fff;padding:6px 3px;font-size:8.5px}td{border:1px solid #dfe3eb;padding:6px 3px;text-align:center}.left{text-align:left}
  .totals{width:46%;margin-left:auto;margin-right:24px}.totals td{border:none;padding:4px 6px}.totals td:first-child{text-align:right;color:#69718a}.totals td:last-child{text-align:right;font-weight:700}.grand td{font-size:13px;border-top:2px solid #101D4A;color:#b3131b}
  .words,.payment,.terms{margin:12px 24px;padding:9px;border:1px solid #dfe3eb;border-radius:6px;line-height:1.55}.signs{display:flex;justify-content:space-between;margin:42px 24px 15px}.sign{width:190px;border-top:1px solid #17213d;padding-top:5px;text-align:center}.footer{text-align:center;background:#f4f6fa;padding:10px;color:#69718a}
  </style></head><body>
  <div class="head"><div class="brand">${logo}<div><h1>${esc(company.name)}</h1><div class="tag">${esc(company.tagline || '')}</div></div></div><div class="co">${esc(company.addressLine1 || '')}<br/>${esc(company.addressLine2 || '')}<br/>${esc(company.addressLine3 || '')} ${esc(company.addressLine4 || '')}<br/>Phone: ${esc(company.phone || '')}<br/>${esc(company.website || '')}<br/>${company.gstin ? `GSTIN: ${esc(company.gstin)}` : ''}</div></div>
  <div class="title">TAX INVOICE</div>
  <div class="info"><div class="box"><span class="label">Invoice No:</span> <span class="strong">${esc(invoiceNo)}</span><br/><span class="label">Invoice Date:</span> ${formatDate(q.quotation_date)}<br/><span class="label">Quotation Ref:</span> ${esc(q.quotation_number)}</div>
  <div class="box"><span class="label">Bill To</span><br/><span class="strong">${esc(customer.name)}</span><br/>${esc(customer.phone)}${customer.address ? `<br/>${esc(customer.address)}` : ''}${customer.site ? `<br/>Site: ${esc(customer.site)}` : ''}${customer.gstin ? `<br/>GSTIN: ${esc(customer.gstin)}` : ''}</div></div>
  <table><tr><th>S.No</th><th>Description</th><th>HSN/SAC</th><th>Qty</th><th>Rate</th><th>Taxable</th><th>GST %</th><th>GST Amt</th><th>Total</th></tr>
  ${productRows}${accessoryRows || ''}${adjustmentRows}${chargeRows || ''}${discountRow}${!productRows && !accessoryRows && !adjustmentRows && !chargeRows ? '<tr><td colspan="9">No items</td></tr>' : ''}</table>
  <table class="totals"><tr><td>Subtotal</td><td>${money(round2(productTaxable + accessoryTaxable + otherTaxable))}</td></tr>${discount ? `<tr><td>Discount</td><td>-${money(discount)}</td></tr>` : ''}<tr><td>Taxable Amount</td><td>${money(taxable)}</td></tr>
  <tr><td>CGST</td><td>${money(cgst)}</td></tr><tr><td>SGST</td><td>${money(sgst)}</td></tr><tr><td>Total GST</td><td>${money(totalTax)}</td></tr><tr class="grand"><td>GRAND TOTAL</td><td>${money(grand)}</td></tr></table>
  <div class="words"><b>Tax Summary:</b> GST is calculated item-wise; transport and labour/additional charges are included for mosquito nets other than Velcro Net. Velcro Net service charges are excluded. Default GST rate ${defaultRate}%. CGST and SGST are shown equally for this invoice.</div>
  ${template.showBankDetails && (co.bankName || co.upiId) ? `<div class="payment"><b>Payment Details</b><br/>${co.bankName ? `Bank: ${esc(co.bankName)}<br/>` : ''}${co.bankAccount ? `A/C: ${esc(co.bankAccount)}<br/>` : ''}${co.bankIfsc ? `IFSC: ${esc(co.bankIfsc)}<br/>` : ''}${co.upiId ? `UPI: ${esc(co.upiId)}` : ''}</div>` : ''}
  ${template.terms ? `<div class="terms"><b>Terms & Conditions</b><br/>${nl2br(template.terms)}</div>` : ''}
  <div class="signs"><div class="sign">Customer Signature</div><div class="sign">Authorised Signatory<br/>For ${esc(company.name)}</div></div>
  <div class="footer">${esc(company.name)} · ${esc(company.phone || '')} · ${esc(company.website || '')}${company.gstin ? ` · GSTIN ${esc(company.gstin)}` : ''}</div>
  </body></html>`;
}

/** PDF filename derived from the sanitized customer name. */
export function quotationFileName(q: Quotation, kind: 'quotation' | 'bill' | 'gst' = 'quotation'): string {
  const token = sanitizeFileToken(q.customer_name);
  const num = String(q.quotation_number ?? '').replace(/[^a-zA-Z0-9_\-]/g, '_') || 'Quotation';
  return kind === 'gst'
    ? `Catchy-Decors-GST-Invoice-${token}-${num}.pdf`
    : kind === 'bill'
      ? `Catchy-Decors-Bill-${token}-${num}.pdf`
      : `Catchy-Decors-Quotation-${token}-${num}.pdf`;
}

/** Product key helper kept for callers that need the unit label. */
export type { ProductKey };
