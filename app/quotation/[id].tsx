import React, { useCallback, useState } from 'react';
import { Alert, Modal, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Linking } from 'react-native';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import * as IntentLauncher from 'expo-intent-launcher';
import * as FileSystem from 'expo-file-system';
import { Button } from '../../src/components/common';
import { EmptyState, toast, confirm } from '../../src/components/common/ui';
import { StatusChip } from '../../src/components/common';
import { colors } from '../../src/constants/colors';
import { profileToCompany } from '../../src/constants/company';
import { getQuotation, deleteQuotation, duplicateQuotation, updateQuotationStatus, updateWorkStatus } from '../../src/services/quotationService';
import { buildQuotationHtml, buildNonGstBillHtml, buildGstBillHtml, quotationFileName } from '../../src/services/pdfService';
import { useSettings } from '../../src/context/SettingsContext';
import { readLogoDataUri } from '../../src/services/logoData';
import { shareQuotationExcel } from '../../src/services/excelShare';
import { gstInputFromQuotation } from '../../src/services/excelService';
import { formatINR, formatDate } from '../../src/utils/currency';
import { getProduct } from '../../src/constants/products';
import type { Quotation, WorkStatus } from '../../src/types/quotation';
import { addPayment, updatePayment, deletePayment, addPaymentAudit, paymentSummary, buildAdvancePaymentMessage, type PaymentEntry, type PaymentMode, type PaymentType } from '../../src/services/paymentService';
import { adminBiometricApproval } from '../../src/services/biometricService';
import { getSession } from '../../src/services/authService';
import { saveBillingDocument } from '../../src/services/billingDocumentService';

export default function QuotationDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [q, setQ] = useState<Quotation | null>(null);
  const [busy, setBusy] = useState(false);
  const { settings } = useSettings();
  const [logoDataUri, setLogoDataUri] = useState('');
  const [payments, setPayments] = useState<PaymentEntry[]>([]);
  const [paid, setPaid] = useState(0);
  const [balance, setBalance] = useState(0);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('UPI');
  const [paymentType, setPaymentType] = useState<PaymentType>('regular');
  const [editPayment, setEditPayment] = useState<PaymentEntry | null>(null);
  const [editAmount, setEditAmount] = useState('');
  const [editMode, setEditMode] = useState<PaymentMode>('UPI');
  const [docPreview, setDocPreview] = useState<{kind:'quotation'|'bill'|'gst';html:string}|null>(null);
  const advanceAlreadyPaid = payments.some(p => p.type === 'advance');

  useFocusEffect(
    useCallback(() => {
      getQuotation(String(id)).then(async (row) => {
        setQ(row);
        if (row) { const p = await paymentSummary(row.id, row.grand_total); setPayments(p.rows); setPaid(p.paid); setBalance(p.balance); }
      });
      readLogoDataUri(settings.profile.logoUri).then(setLogoDataUri);
    }, [id, settings.profile.logoUri])
  );

  if (!q) {
    return (
      <View style={styles.root}>
        <EmptyState icon="🔍" title="Quotation not found" />
      </View>
    );
  }

  async function pdf(kind: 'quotation' | 'bill' | 'gst' = 'quotation'): Promise<string | null> {
    try {
      setBusy(true);
      const resolvedLogo = logoDataUri || await readLogoDataUri(settings.profile.logoUri);
      const ctx = { profile: settings.profile, template: settings.template, logoDataUri: resolvedLogo };
      const storedGst = gstInputFromQuotation(q!);
      const gst = {
        enabled: storedGst?.enabled ?? false,
        percent: storedGst?.percent ?? 0,
        invoiceNumber: storedGst?.invoiceNumber ?? '',
        company: { ...profileToCompany(settings.profile), ...(storedGst?.company ?? {}) },
        customer: { name: q!.customer_name ?? '', phone: q!.customer_phone ?? '', address: '', site: q!.site_location ?? '', gstin: '', ...(storedGst?.customer ?? {}) },
      };
      const html =
        kind === 'gst'
          ? buildGstBillHtml(q!, gst, ctx)
          : kind === 'bill'
            ? buildNonGstBillHtml(q!, ctx)
            : buildQuotationHtml(q!, null, ctx);
      if (kind === 'bill' || kind === 'gst') {
        await saveBillingDocument(q!, kind, paid);
      }
      const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
      // expo-print creates a UUID temp filename. Copy it to our branded filename
      // before sharing so WhatsApp/Files shows the real document name.
      const namedUri = `${FileSystem.cacheDirectory}${quotationFileName(q!, kind)}`;
      const existing = await FileSystem.getInfoAsync(namedUri);
      if (existing.exists) await FileSystem.deleteAsync(namedUri, { idempotent: true });
      await FileSystem.copyAsync({ from: uri, to: namedUri });
      toast(kind === 'gst' ? 'GST Tax Invoice ready' : kind === 'bill' ? 'Bill Without GST ready' : 'Quotation PDF ready');
      return namedUri;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error('[Catchy Decors] PDF generation failed:', error);
      Alert.alert('PDF generation failed', detail.slice(0, 220) || 'Unknown PDF error. Please try again.');
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function previewPdf(kind: 'quotation' | 'bill' | 'gst'): Promise<void> {
    // Generate the exact branded multi-page PDF, then hand it to Android's
    // installed PDF-capable apps. This avoids bundling a heavy native viewer.
    const uri = await pdf(kind);
    if (!uri) return;
    try {
      const contentUri = await FileSystem.getContentUriAsync(uri);
      await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
        data: contentUri,
        flags: 1,
        type: 'application/pdf',
      });
    } catch {
      // Some Android builds do not route content:// directly. Sharing still
      // exposes installed PDF viewers / Files as a safe fallback.
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'application/pdf', dialogTitle: 'Open PDF' });
      } else {
        Alert.alert('PDF Viewer', 'No PDF viewer is available on this phone.');
      }
    }
  }

  async function shareWorkDetailsPdf(): Promise<void> {
    try {
      setBusy(true);
      const esc = (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      const detail = (value?: string) => {
        if (!value) return '';
        try {
          const meta = JSON.parse(value);
          if (meta?.__mosquitoMeta === 1) {
            return [meta.description, meta.frameColor ? `Frame: ${meta.frameColor}` : '', meta.openMethod ? `Opening: ${meta.openMethod}` : '', meta.leftOpenCount !== undefined ? `Left open: ${meta.leftOpenCount}` : '', meta.rightOpenCount !== undefined ? `Right open: ${meta.rightOpenCount}` : '', meta.doorSplitCount ? `Door splits: ${meta.doorSplitCount}` : '', meta.additionalSqft ? `Additional area: ${meta.additionalSqft} sq.ft` : ''].filter(Boolean).join(' · ');
          }
        } catch {}
        return value;
      };
      const items = q!.items ?? [];
      const accessories = q!.accessories ?? [];
      const photos = q!.reference_photos ?? [];
      if (!items.length && !accessories.length && !photos.length) {
        Alert.alert('No Work Details', 'இந்த quotation-க்கு measurements, accessories அல்லது reference photos இல்லை.');
        return;
      }
      const measurementRows = items.map((m, i) => {
        const fabric = [detail(m.fabric_type), m.fabric_area ? `Fabric area: ${m.fabric_area} sq.ft` : '', m.fabric_quantity_mtr ? `Fabric required: ${m.fabric_quantity_mtr} mtr` : ''].filter(Boolean).join(' · ');
        const lining = m.lining_type ? `${m.lining_type}${m.lining_fabric ? ` — ${m.lining_fabric}` : ''}${m.lining_quantity ? ` · ${m.lining_quantity} mtr` : ''}` : '';
        return `<tr><td>${i + 1}</td><td>${esc(m.area_name)}</td><td>${esc(getProduct(m.product_type).name)} ${esc(m.type || '')}</td><td>${esc(m.width)} × ${esc(m.height)} ${esc(m.measurement_unit || 'inch')}</td><td>${esc(m.part ?? '')}</td><td>${esc(fabric)}</td><td>${esc(lining)}</td><td>${Number(m.quantity || 0).toFixed(2)}</td></tr>`;
      }).join('');
      const accessoryRows = accessories.map((a, i) => `<tr><td>${i + 1}</td><td>${esc(a.area_name)}</td><td>${esc(a.track_type)}</td><td>${esc(a.width)} inch</td><td>${esc(a.part ?? '')}</td><td>${Number(a.quantity || 0).toFixed(2)}</td></tr>`).join('');
      const photoHtml = photos.map((photo) => `<div class="photo"><b>${esc(photo.area_name || 'General')} — ${esc(photo.label || 'Reference Photo')}</b><img src="${esc(photo.data_uri)}" /></div>`).join('');
      const html = `<!doctype html><html><head><meta charset="utf-8"/><style>
        @page{size:A4;margin:12mm}body{font-family:Arial,sans-serif;color:#17213d;font-size:10px}
        h1{font-size:20px;color:#101D4A;margin:0 0 4px}h2{font-size:14px;color:#101D4A;margin:20px 0 8px}
        .muted{color:#667085;font-size:9px;margin-top:3px}
        table{width:100%;border-collapse:collapse;margin:8px 0 16px;font-size:8.5px}
        th{background:#101D4A;color:#fff;padding:6px;text-align:left}td{padding:6px;border:1px solid #e3e6ed;vertical-align:top}
        tr{page-break-inside:avoid}.photo{page-break-inside:avoid;margin:12px 0 18px}.photo img{display:block;max-width:100%;max-height:230px;object-fit:contain;margin-top:8px;border:1px solid #e3e6ed;padding:4px}
        .empty{color:#667085;font-style:italic}
      </style></head><body>
        <h1>CATCHY DECORS</h1><h2>Work Details — ${esc(q!.quotation_number)}</h2>
        <b>${esc(q!.customer_name || '')}</b><div class="muted">${esc(q!.customer_phone || '')} · ${esc(formatDate(q!.quotation_date))}</div>
        <h2>Measurements & Fabric Details (${items.length})</h2>
        ${items.length ? `<table><tr><th>S.No</th><th>Room / Area</th><th>Product / Type</th><th>Size</th><th>Part</th><th>Fabric / Material</th><th>Lining</th><th>Qty</th></tr>${measurementRows}</table>` : '<p class="empty">No measurement records.</p>'}
        <h2>Accessories Details (${accessories.length})</h2>
        ${accessories.length ? `<table><tr><th>S.No</th><th>Room / Area</th><th>Accessory / Track</th><th>Width</th><th>Part</th><th>Qty / Length</th></tr>${accessoryRows}</table>` : '<p class="empty">No accessories records.</p>'}
        <h2>Reference Photos (${photos.length})</h2>${photoHtml || '<p class="empty">No reference photos attached.</p>'}
      </body></html>`;
      const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
      const safeNumber = q!.quotation_number.replace(/[^a-zA-Z0-9_-]/g, '-');
      const namedUri = `${FileSystem.cacheDirectory}Catchy-Decors-Work-Details-${safeNumber}.pdf`;
      const existing = await FileSystem.getInfoAsync(namedUri);
      if (existing.exists) await FileSystem.deleteAsync(namedUri, { idempotent: true });
      await FileSystem.copyAsync({ from: uri, to: namedUri });
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(namedUri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf', dialogTitle: `Work Details — ${q!.quotation_number}` });
      } else {
        const contentUri = await FileSystem.getContentUriAsync(namedUri);
        await IntentLauncher.startActivityAsync('android.intent.action.VIEW', { data: contentUri, flags: 1, type: 'application/pdf' });
      }
      toast(`Work Details PDF ready — ${q!.quotation_number}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      Alert.alert('Work Details PDF failed', message.slice(0, 220) || 'Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function sharePdf(kind: 'quotation' | 'bill' | 'gst'): Promise<void> {
    const uri = await pdf(kind);
    if (!uri || !(await Sharing.isAvailableAsync())) return;
    await Sharing.shareAsync(uri, {
      mimeType: 'application/pdf',
      dialogTitle: quotationFileName(q!, kind),
      UTI: 'com.adobe.pdf',
    });
  }

  return (
    <>
    <ScrollView style={styles.root} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Text style={styles.title}>{q.quotation_number}</Text>
        <StatusChip status={q.status} />
      </View>
      <Text style={styles.sub}>{q.customer_name} · {q.customer_phone} · {formatDate(q.quotation_date)}</Text>
      <Button title="Edit Quotation" icon="create-outline" variant="accent" style={{marginTop:12}} onPress={async()=>{if(q.status==='completed'||balance<=0){const auth=await adminBiometricApproval('Edit completed quotation');if(!auth.ok)return Alert.alert('Admin Verification',auth.error||'Verification failed');}router.push(`/quotation/edit?id=${q.id}`);}} />

      <View style={styles.card}>
        <Text style={styles.sec}>Items</Text>
        {(q.items ?? []).map((it) => (
          <View key={it.id} style={styles.itemRow}>
            <Text style={styles.itemText}>{it.area_name} · {getProduct(it.product_type).name} · {it.quantity}</Text>
            <Text style={styles.itemTotal}>{formatINR(it.total, false)}</Text>
          </View>
        ))}
        {(q.accessories ?? []).map((a) => (
          <View key={a.id} style={styles.itemRow}>
            <Text style={styles.itemText}>{a.area_name} · {a.track_type} · {a.quantity}</Text>
            <Text style={styles.itemTotal}>{formatINR(a.total, false)}</Text>
          </View>
        ))}
        {(q.charges ?? []).map((c) => (
          <View key={c.id} style={styles.itemRow}>
            <Text style={[styles.itemText, c.total < 0 ? { color: colors.success } : null]}>{c.description} {c.total < 0 ? '(discount)' : ''}</Text>
            <Text style={[styles.itemTotal, c.total < 0 ? { color: colors.success } : null]}>{formatINR(c.total, false)}</Text>
          </View>
        ))}
        <View style={[styles.itemRow, { borderTopWidth: 2, borderTopColor: colors.navy, paddingTop: 10, marginTop: 6 }]}>
          <Text style={styles.grandLbl}>GRAND TOTAL</Text>
          <Text style={styles.grandVal}>{formatINR(q.grand_total)}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.sec}>Order / Work Status</Text>
        <Text style={styles.workCurrent}>{(q.work_status ?? 'quotation').replace(/_/g, ' ').toUpperCase()}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.workRow}>
          {([
            ['quotation','Quotation'],['confirmed','Confirmed'],['payment_pending','Payment Pending'],['paid','Paid']
          ] as [WorkStatus,string][]).map(([value,label])=><TouchableOpacity key={value} onPress={async()=>{await updateWorkStatus(q.id,value);setQ(await getQuotation(q.id));toast(`Work status: ${label}`);}} style={[styles.workChip,(q.work_status??'quotation')===value&&styles.workChipOn]}><Text style={[styles.workChipText,(q.work_status??'quotation')===value&&styles.workChipTextOn]}>{label}</Text></TouchableOpacity>)}
        </ScrollView>
      </View>

      <View style={styles.card}>
        <Text style={styles.sec}>Payment & Balance</Text>
        <View style={styles.paySummary}><View><Text style={styles.payLabel}>Paid</Text><Text style={styles.paid}>{formatINR(paid)}</Text></View><View><Text style={styles.payLabel}>Balance</Text><Text style={styles.balance}>{formatINR(balance)}</Text></View></View>
        <Text style={styles.payLabel}>Payment Type</Text>
        <View style={styles.modeRow}>{(['advance','regular'] as PaymentType[]).map(t=><TouchableOpacity key={t} onPress={()=>{ if(t==='advance' && advanceAlreadyPaid) return; setPaymentType(t); }} style={[styles.mode,paymentType===t&&styles.modeOn,t==='advance'&&advanceAlreadyPaid?{opacity:0.4}:null]}><Text style={[styles.modeText,paymentType===t&&styles.modeTextOn]}>{t==='advance'?'Advance Payment':'Regular Payment'}</Text></TouchableOpacity>)}</View>
        <TextInput style={styles.payInput} value={paymentAmount} onChangeText={setPaymentAmount} keyboardType="decimal-pad" placeholder="Enter payment amount" />
        <View style={styles.modeRow}>{(['Cash','UPI','Bank'] as PaymentMode[]).map(m=><TouchableOpacity key={m} onPress={()=>setPaymentMode(m)} style={[styles.mode, paymentMode===m&&styles.modeOn]}><Text style={[styles.modeText,paymentMode===m&&styles.modeTextOn]}>{m}</Text></TouchableOpacity>)}</View>
        <Button title="Add Payment" icon="cash" variant="accent" onPress={async()=>{
          // Accept both plain decimal input (30000.70) and display-style
          // Indian grouping (30,000.70). Number("30,000.70") is NaN.
          const normalizedAmount = paymentAmount.replace(/,/g, '').trim();
          const amount=Number(normalizedAmount)||0;
          if(paymentType==='advance' && advanceAlreadyPaid) return Alert.alert('Advance Payment','Advance payment can be added only once. Please use Regular Payment.');
          if(amount<=0) return Alert.alert('Payment','Enter a valid amount.');
          if(amount>balance + 0.001) return Alert.alert('Payment',`Balance amount is ${formatINR(balance)}`);
          await addPayment({quotationId:q.id,amount,mode:paymentMode,type:paymentType});
          const p=await paymentSummary(q.id,q.grand_total);
          setPayments(p.rows); setPaid(p.paid); setBalance(p.balance); setPaymentAmount('');
          if (paymentType === 'advance') setPaymentType('regular');
          // Keep work status consistent with the actual payment balance.
          // Full payment automatically closes the job as Paid; a partial payment
          // moves a completed job to Payment Pending.
          if (p.balance <= 0 && q.work_status !== 'paid') {
            await updateWorkStatus(q.id,'paid');
            setQ(await getQuotation(q.id));
          } else if (p.balance > 0 && q.work_status === 'completed') {
            await updateWorkStatus(q.id,'payment_pending');
            setQ(await getQuotation(q.id));
          }
          if (paymentType === 'advance') {
            const rawPhone=String(q.customer_phone??'').replace(/\D/g,'');
            const mobile=rawPhone.length===10?`91${rawPhone}`:rawPhone;
            if (mobile) {
              const msg=buildAdvancePaymentMessage({customerName:q.customer_name,quotationNumber:q.quotation_number,total:q.grand_total,advanceAmount:amount,balance:p.balance,paymentMode});
              const waUrl=`https://wa.me/${mobile}?text=${encodeURIComponent(msg)}`;
              if(await Linking.canOpenURL(waUrl)) await Linking.openURL(waUrl);
            }
          }
          toast(p.balance <= 0 ? 'Payment saved · Fully paid' : paymentType === 'advance' ? 'Advance payment saved' : 'Payment saved');
        }}/>
        {payments.slice(0,5).map(p=><TouchableOpacity key={p.id} style={styles.paymentRow} onPress={()=>{setEditPayment(p);setEditAmount(String(p.amount));setEditMode(p.mode);}}><Text style={styles.itemText}>{new Date(p.date).toLocaleDateString('en-IN')} · {p.type === 'advance' ? 'Advance · ' : ''}{p.mode}\n<Text style={{fontSize:11,color:colors.textMuted}}>Tap to Edit / Delete · Admin verification required</Text></Text><Text style={[styles.itemTotal,{color:'#16A34A'}]}>+ {formatINR(p.amount)}</Text></TouchableOpacity>)}
        {editPayment ? <View style={{marginTop:12,padding:12,borderWidth:1,borderColor:'#D9DEEA',borderRadius:12}}><Text style={styles.sec}>Edit Payment</Text><TextInput style={styles.payInput} value={editAmount} onChangeText={setEditAmount} keyboardType="decimal-pad" placeholder="Payment amount"/><View style={styles.modeRow}>{(['Cash','UPI','Bank'] as PaymentMode[]).map(m=><TouchableOpacity key={m} onPress={()=>setEditMode(m)} style={[styles.mode,editMode===m&&styles.modeOn]}><Text style={[styles.modeText,editMode===m&&styles.modeTextOn]}>{m}</Text></TouchableOpacity>)}</View><View style={{gap:8}}><Button title="Verify Admin & Save Edit" icon="finger-print" variant="accent" onPress={async()=>{const amount=Number(editAmount.replace(/,/g,'').trim())||0;if(amount<=0)return Alert.alert('Payment','Enter a valid amount.');const auth=await adminBiometricApproval('Edit payment');if(!auth.ok)return Alert.alert('Admin Verification',auth.error||'Verification failed');const session=await getSession();const old=editPayment;await updatePayment(old.id,amount,editMode);await addPaymentAudit({paymentId:old.id,quotationId:q.id,action:'edit',oldAmount:old.amount,newAmount:amount,oldMode:old.mode,newMode:editMode,admin:session?.name||'Admin'});const s=await paymentSummary(q.id,q.grand_total);setPayments(s.rows);setPaid(s.paid);setBalance(s.balance);setEditPayment(null);if(s.balance<=0){await updateWorkStatus(q.id,'paid');await updateQuotationStatus(q.id,'completed');}else if(q.work_status==='paid'){await updateWorkStatus(q.id,'payment_pending');}setQ(await getQuotation(q.id));toast('Payment updated after Admin verification');}}/><Button title="Verify Admin & Delete Payment" icon="trash-outline" variant="outline" onPress={async()=>{const auth=await adminBiometricApproval('Delete payment');if(!auth.ok)return Alert.alert('Admin Verification',auth.error||'Verification failed');const session=await getSession();const old=editPayment;await deletePayment(old.id);await addPaymentAudit({paymentId:old.id,quotationId:q.id,action:'delete',oldAmount:old.amount,oldMode:old.mode,admin:session?.name||'Admin'});const s=await paymentSummary(q.id,q.grand_total);setPayments(s.rows);setPaid(s.paid);setBalance(s.balance);setEditPayment(null);if(s.balance>0&&q.work_status==='paid')await updateWorkStatus(q.id,'payment_pending');setQ(await getQuotation(q.id));toast('Payment deleted after Admin verification');}}/><Button title="Cancel" variant="outline" onPress={()=>setEditPayment(null)}/></View></View>:null}
      </View>

      <View style={styles.card}>
        <Text style={styles.sec}>WhatsApp & Due Reminder</Text>
        <Button
          title={balance <= 0 || q.work_status === 'paid' ? 'Send Thank You Message' : 'Send Balance Reminder'}
          icon="logo-whatsapp"
          variant="accent"
          onPress={async()=>{
            const phone=String(q.customer_phone??'').replace(/\D/g,'');
            if(!phone) return Alert.alert('WhatsApp','Customer mobile number is missing.');
            const mobile=phone.length===10?`91${phone}`:phone;
            const fullyPaid = balance <= 0 || q.work_status === 'paid';
            const companyName = settings.profile.name || 'Catchy Decors';
            const companyPhone = settings.profile.phone || '';
            const companyAddress = [
              settings.profile.addressLine1,
              settings.profile.addressLine2,
              settings.profile.addressLine3,
              settings.profile.addressLine4,
            ].filter(Boolean).join(', ');
            const workDetails = [
              ...(q.items ?? []).map((it) => `${it.area_name ? `${it.area_name} - ` : ''}${getProduct(it.product_type).name}`),
              ...(q.accessories ?? []).map((a) => `${a.area_name ? `${a.area_name} - ` : ''}${a.track_type || 'Accessory'}`),
            ].filter(Boolean).join(', ');
            const reviewUrl = 'https://g.page/r/CZXutlVz8pW4EBM/review';
            const latestPaymentMode = payments[0]?.mode || paymentMode;
            const msg = fullyPaid
              ? `Payment Received ✅\n\nHello ${q.customer_name || ''},\nWe have received your payment in full. Thank you for choosing ${companyName}! 🙏\n\nQuotation: ${q.quotation_number}\nTotal Amount: ${formatINR(q.grand_total)}\nPaid Amount: ${formatINR(paid)}\nBalance: ${formatINR(balance)}\nPayment Mode: ${latestPaymentMode}\n\nWe would be happy to serve you again.\n\nOur Products & Services:\n• Customized Curtains\n• Premium Blinds\n• Wallpaper\n• Headboards\n• Wooden Sofa & Seat Cushions\n• Flooring Mats\n• Mosquito Nets\n• Curtain Tracks & Accessories\n• Motorized Curtains & Blinds\n\n🌐 www.catchydecors.in\n⭐ Google Review: ${reviewUrl}\n\n${companyName}${companyPhone ? `\n📞 ${companyPhone}` : ''}${companyAddress ? `\n📍 ${companyAddress}` : ''}`
              : `Payment Reminder\n\nHello ${q.customer_name || ''},\nQuotation: ${q.quotation_number}\nTotal Amount: ${formatINR(q.grand_total)}\nPaid Amount: ${formatINR(paid)}\nPayment Mode: ${latestPaymentMode}\nBalance Due: ${formatINR(balance)}\n\nKindly arrange payment of the outstanding balance at your earliest convenience. Thank you.\n\n${companyName}${companyPhone ? `\n📞 ${companyPhone}` : ''}${companyAddress ? `\n📍 ${companyAddress}` : ''}`;
            const url=`https://wa.me/${mobile}?text=${encodeURIComponent(msg)}`;
            if(await Linking.canOpenURL(url)) await Linking.openURL(url); else Alert.alert('WhatsApp','Unable to open WhatsApp.');
          }}
        />
        <View style={{height:8}}/>
        <Button title="Share Quotation PDF to WhatsApp" icon="logo-whatsapp" variant="outline" disabled={busy} onPress={async()=>{
          const uri=await pdf('quotation');
          if(uri && await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri,{mimeType:'application/pdf',dialogTitle:`WhatsApp - ${quotationFileName(q)}`});
        }}/>
      </View>

      <View style={{ gap: 10, marginTop: 16 }}>
        <View style={styles.card}>
          <Text style={styles.sec}>PDF & Billing</Text>
          <Button title="Quotation PDF" icon="document-text-outline" variant="accent" onPress={() => previewPdf('quotation')} disabled={busy} />
          <View style={{ height: 8 }} />
          <Button title="Download Work Details PDF" icon="download-outline" variant="outline" onPress={shareWorkDetailsPdf} disabled={busy} />
          <View style={{ height: 8 }} />
          <Button title="Bill Without GST" icon="receipt-outline" variant="outline" onPress={() => previewPdf('bill')} disabled={busy} />
          <View style={{ height: 8 }} />
          <Button title="GST Tax Invoice" icon="receipt" variant="outline" onPress={() => previewPdf('gst')} disabled={busy || !q.gst?.enabled} />
          {!q.gst?.enabled ? <Text style={styles.billingHint}>Enable GST in the quotation to generate the GST Tax Invoice.</Text> : null}
          <View style={styles.moreDivider} />
          <Text style={styles.moreTitle}>More Options</Text>
          <Button
            title={busy ? 'Building Excel…' : 'Export Excel (.xlsx)'}
            icon="grid-outline"
            variant="ghost"
            disabled={busy}
            onPress={async () => {
              setBusy(true);
              try {
                const res = await shareQuotationExcel(
                  q,
                  { profile: settings.profile, template: settings.template, logoDataUri },
                  gstInputFromQuotation(q),
                  q.gst?.enabled ? 'both' : 'quotation'
                );
                toast(`Excel ready — ${res.name}`);
              } catch {
                toast('Excel export failed');
              } finally {
                setBusy(false);
              }
            }}
          />
        </View>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button title="Duplicate" icon="copy" variant="outline" style={{ flex: 1 }} onPress={async () => {
            const copy = await duplicateQuotation(q.id);
            if (copy) {
              toast(`Duplicated as ${copy.quotation_number}`);
              router.replace(`/quotation/${copy.id}`);
            }
          }} />
          <Button title="Edit" icon="pencil" variant="outline" style={{ flex: 1 }} onPress={() => router.push(`/quotation/new?customerId=${q.customer_id}` as never)} />
        </View>
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
          {(['draft', 'sent', 'approved', 'completed'] as const).map((s) => (
            <Button key={s} title={s.toUpperCase()} variant={q.status === s ? 'primary' : 'ghost'} style={{ paddingVertical: 8 }} onPress={async () => {
              await updateQuotationStatus(q.id, s);
              setQ(await getQuotation(q.id));
              toast(`Marked as ${s}`);
            }} />
          ))}
        </View>
        <Button title="Delete Quotation" icon="trash" variant="danger" onPress={() =>
          confirm('Delete Quotation', `Delete ${q.quotation_number}? This cannot be undone.`, async () => {
            await deleteQuotation(q.id);
            toast('Deleted');
            router.back();
          })
        } />
      </View>
    </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  title: { fontSize: 22, fontWeight: '900', color: colors.navy },
  sub: { color: colors.textMuted, fontSize: 13, marginTop: 4, marginBottom: 14 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 16, elevation: 2 },
  sec: { fontWeight: '800', color: colors.text, marginBottom: 8, fontSize: 15 },
  itemRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 5 },
  itemText: { flex: 1, color: colors.textDark, fontSize: 13, marginRight: 10 },
  itemTotal: { fontWeight: '700', color: colors.navy },
  grandLbl: { fontWeight: '900', color: colors.navy, fontSize: 14.5 },
  grandVal: { fontWeight: '900', color: colors.red, fontSize: 16.5 },
  workCurrent:{fontSize:16,fontWeight:'900',color:colors.orange,marginBottom:10},workRow:{gap:8,paddingBottom:4},workChip:{paddingHorizontal:13,paddingVertical:9,borderRadius:999,backgroundColor:'#E9EDF4'},workChipOn:{backgroundColor:colors.navy},workChipText:{fontSize:12,fontWeight:'700',color:colors.textMuted},workChipTextOn:{color:'#fff'},
  paySummary:{flexDirection:'row',justifyContent:'space-between',backgroundColor:'#F6F8FC',borderRadius:12,padding:14,marginBottom:12},
  payLabel:{fontSize:11,color:colors.textMuted},paid:{fontSize:18,fontWeight:'900',color:colors.success,marginTop:2},balance:{fontSize:18,fontWeight:'900',color:colors.red,marginTop:2},
  billingHint:{fontSize:11.5,color:colors.textMuted,marginTop:8},moreDivider:{height:1,backgroundColor:colors.border,marginVertical:14},moreTitle:{fontSize:12,fontWeight:'800',color:colors.textMuted,marginBottom:8},
  payInput:{borderWidth:1,borderColor:'#DDE2EA',borderRadius:12,padding:12,marginBottom:10,color:colors.text},modeRow:{flexDirection:'row',gap:8,marginBottom:12},mode:{paddingHorizontal:16,paddingVertical:8,borderRadius:999,backgroundColor:'#E9EDF4'},modeOn:{backgroundColor:colors.navy},modeText:{color:colors.textMuted,fontWeight:'700'},modeTextOn:{color:'#fff'},paymentRow:{flexDirection:'row',justifyContent:'space-between',paddingVertical:7,borderBottomWidth:1,borderBottomColor:'#EEF1F5'},
});
