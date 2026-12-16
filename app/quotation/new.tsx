import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Image, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Button, Card, Field, SectionTitle } from '../../src/components/common';
import { toast } from '../../src/components/common/ui';
import { colors } from '../../src/constants/colors';
import { quantityColumnLabel, getProduct } from '../../src/constants/products';
import { getCustomer } from '../../src/services/customerService';
import {
  loadDraftMeasurements,
  loadDraftAccessories,
  saveAccessories,
  saveChargesDraft,
  loadChargesDraft,
  type MeasurementInput,
  buildMeasurement,
} from '../../src/services/measurementService';
import {
  buildCharges,
  computeGrandTotal,
  otherChargesTotalFrom,
  bundleFromChargesWithExtras,
  saveQuotation,
  emptyChargesBundle,
  newExtraRow,
  stitchingQuantity,
  type ChargesBundle,
  type ExtraChargeRow,
} from '../../src/services/quotationService';
import { nextQuotationNumber, peekQuotationNumber } from '../../src/utils/quotationNumber';
import { formatINR } from '../../src/utils/currency';
import { numericInput } from '../../src/utils/validation';
import { round2, calculateAccessories, calculateTotal } from '../../src/utils/calculations';
import type { Customer } from '../../src/types/customer';
import type { Measurement, Accessory, OtherCharge } from '../../src/types/measurement';
import type { MaterialReferencePhoto, Quotation } from '../../src/types/quotation';

const uid = () => Math.random().toString(36).slice(2);

function mosquitoMetaText(item: Measurement): string {
  if (item.product_type !== 'mosquito_net') return '';
  try {
    const meta = JSON.parse(item.fabric_type || '');
    if (meta?.__mosquitoMeta !== 1) return '';
    const parts = [meta.description, meta.frameColor ? `Frame: ${meta.frameColor}` : '', meta.openMethod ? `Open: ${meta.openMethod}` : '', meta.openMethod === 'Left Open' && meta.leftOpenCount ? `Left opening doors: ${meta.leftOpenCount}` : '', meta.openMethod === 'Right Open' && meta.rightOpenCount ? `Right opening doors: ${meta.rightOpenCount}` : '', meta.doorSplitCount ? `Split: ${meta.doorSplitCount}` : ''].filter(Boolean);
    return parts.join(' · ');
  } catch { return ''; }
}

interface AccRow {
  id: string;
  area: string;
  trackType: string;
  width: string;
  price: string;
}

export default function NewQuotation() {
  const params = useLocalSearchParams<{ customerId?: string }>();
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [items, setItems] = useState<Measurement[]>([]);
  const [accRows, setAccRows] = useState<AccRow[]>([]);
  const [qNumber, setQNumber] = useState('');
  const [charges, setCharges] = useState<ChargesBundle>(emptyChargesBundle);
  const [saving, setSaving] = useState(false);
  const [fabricCommonRates, setFabricCommonRates] = useState<Record<string, string>>({});
  const [commonLiningRate, setCommonLiningRate] = useState('');
  const [referencePhotos, setReferencePhotos] = useState<MaterialReferencePhoto[]>([]);
  const draftReady = useRef(false);
  const draftSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useFocusEffect(
    useCallback(() => {
      (async () => {
        const cid = params.customerId ?? (await AsyncStorage.getItem('cd_current_customer'));
        if (!cid) {
          router.replace('/customer/new?mode=quotation');
          return;
        }
        const c = await getCustomer(cid);
        setCustomer(c);
        try {
          const savedPhotos = await AsyncStorage.getItem(`cd_reference_photos_draft_${cid}`);
          setReferencePhotos(savedPhotos ? JSON.parse(savedPhotos) : []);
        } catch { setReferencePhotos([]); }
        setItems(await loadDraftMeasurements(cid));
        const draftAcc = await loadDraftAccessories(cid);
        setAccRows(
          draftAcc.map((a) => ({
            id: a.id,
            area: a.area_name,
            trackType: a.track_type,
            width: String(a.width || ''),
            price: String(a.price || ''),
          }))
        );
        const draftCharges = await loadChargesDraft(cid);
        if (draftCharges.length > 0) setCharges(bundleFromChargesWithExtras(draftCharges));
        setQNumber(await peekQuotationNumber());
        draftReady.current = true;
      })();
    }, [params.customerId])
  );

  const curtainParts = useMemo(() => round2(items.filter((i) => i.product_type === 'curtains').reduce((s, i) => s + (i.part || 0), 0)), [items]);

  // Keep Accessories + Other Charges safe even when the user presses Android Back
  // or navigates to another screen without tapping Save Draft.
  useEffect(() => {
    if (!draftReady.current || !customer) return;
    if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
    draftSaveTimer.current = setTimeout(async () => {
      const accDraft: Accessory[] = accRows.map((r) => ({
        id: r.id,
        customer_id: customer.id,
        area_name: r.area,
        track_type: r.trackType,
        width: Number(r.width) || 0,
        quantity: calculateAccessories(r.width),
        price: Number(r.price) || 0,
        total: calculateTotal(calculateAccessories(r.width), r.price),
      }));
      await saveAccessories(customer.id, accDraft);
      await saveChargesDraft(customer.id, buildCharges({ ...charges, stitchingQty: String(curtainParts || '') }).charges);
      await AsyncStorage.setItem(`cd_reference_photos_draft_${customer.id}`, JSON.stringify(referencePhotos));
    }, 250);
    return () => { if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current); };
  }, [accRows, charges, customer, curtainParts, referencePhotos]);

  function accQty(r: AccRow): number { return calculateAccessories(r.width); }
  function accTotal(r: AccRow): number { return calculateTotal(accQty(r), r.price); }

  const subtotal = useMemo(() => items.reduce((s, i) => s + i.total, 0), [items]);
  const accessoriesTotal = useMemo(() => accRows.reduce((s, r) => s + accTotal(r), 0), [accRows]);
  const liningItems = useMemo(() => items.filter(i => i.product_type === 'curtains' && i.type !== 'Sheer' && !!i.lining_type), [items]);
  const effectiveCharges = useMemo(() => ({ ...charges, stitchingQty: String(curtainParts || ''), extras: [
    ...liningItems.filter(i => Number(i.lining_price) > 0 && Number(i.lining_quantity ?? i.quantity) > 0).map(i => ({ id: `lining-${i.id}`, description: `${i.lining_type} - ${i.area_name}`, quantity: String(i.lining_quantity ?? i.quantity), amount: String(i.lining_price) })),
    ...charges.extras.filter(r => !String(r.id).startsWith('lining-') && !/^(Blackout Lining|Semi Lining)\s*-/i.test(r.description)),
  ] }), [charges, curtainParts, liningItems]);
  const bundle = useMemo(() => buildCharges(effectiveCharges), [effectiveCharges]);
  const grandTotal = computeGrandTotal(subtotal, accessoriesTotal, bundle.totals);

  const mainFabricTotals = useMemo(() => {
    const totals = new Map<string, number>();
    items.filter(i => i.product_type === 'curtains' && i.type !== 'Sheer' && (i.fabric_type ?? '').trim())
      .forEach(i => {
        const name = (i.fabric_type ?? '').trim();
        const key = name.toLocaleLowerCase();
        const existing = [...totals.keys()].find(k => k.toLocaleLowerCase() === key) ?? name;
        totals.set(existing, round2((totals.get(existing) ?? 0) + (Number(i.quantity) || 0)));
      });
    return [...totals.entries()].map(([name, quantity]) => ({ name, quantity }));
  }, [items]);
  const sheerFabricTotals = useMemo(() => {
    const totals = new Map<string, number>();
    items.filter(i => i.product_type === 'curtains' && i.type === 'Sheer' && (i.fabric_type ?? '').trim())
      .forEach(i => {
        const name = (i.fabric_type ?? '').trim();
        const key = name.toLocaleLowerCase();
        const existing = [...totals.keys()].find(k => k.toLocaleLowerCase() === key) ?? name;
        totals.set(existing, round2((totals.get(existing) ?? 0) + (Number(i.quantity) || 0)));
      });
    return [...totals.entries()].map(([name, quantity]) => ({ name, quantity }));
  }, [items]);
  const fabricNote = [
    ...mainFabricTotals.map(f => `Main Fabric — ${f.name}: ${f.quantity} mtr`),
    ...sheerFabricTotals.map(f => `Sheer Fabric — ${f.name}: ${f.quantity} mtr`),
  ].join(' | ');

  function applyFabricGroupRate(name: string, layer: 'Main' | 'Sheer', value: string) {
    const rate = Number(numericInput(value)) || 0;
    const key = name.trim().toLocaleLowerCase();
    setFabricCommonRates(current => ({ ...current, [layer + '|' + key]: value }));
    setItems(current => current.map(item => {
      const matchesLayer = layer === 'Sheer' ? item.type === 'Sheer' : item.type !== 'Sheer';
      const matches = item.product_type === 'curtains' && matchesLayer && (item.fabric_type ?? '').trim().toLocaleLowerCase() === key;
      return matches ? { ...item, price: rate, total: calculateTotal(item.quantity, rate) } : item;
    }));
  }
  function updateFabricItemRate(id: string, value: string) {
    const rate = Number(numericInput(value)) || 0;
    setItems(current => current.map(item => item.id === id ? { ...item, price: rate, total: calculateTotal(item.quantity, rate) } : item));
  }
  function applyCommonLiningRate(value: string) {
    setCommonLiningRate(value);
    const rate = Number(numericInput(value)) || 0;
    setItems(current => current.map(item => item.product_type === 'curtains' && item.type !== 'Sheer' && !!item.lining_type
      ? { ...item, lining_price: rate, lining_total: calculateTotal(Number(item.lining_quantity ?? item.quantity) || 0, rate) }
      : item));
  }
  function updateLiningItemRate(id: string, value: string) {
    const rate = Number(numericInput(value)) || 0;
    setItems(current => current.map(item => item.id === id
      ? { ...item, lining_price: rate, lining_total: calculateTotal(Number(item.lining_quantity ?? item.quantity) || 0, rate) }
      : item));
  }

  function updExtra(id: string, patch: Partial<ExtraChargeRow>) {
    setCharges((c) => ({ ...c, extras: c.extras.map((r) => (r.id === id ? { ...r, ...patch } : r)) }));
  }
  function addExtra() {
    setCharges((c) => ({ ...c, extras: [...c.extras, newExtraRow()] }));
  }
  function removeExtra(id: string) {
    setCharges((c) => ({ ...c, extras: c.extras.filter((r) => r.id !== id) }));
  }

  function addAccRow() {
    setAccRows((r) => [...r, { id: uid(), area: '', trackType: 'Aluminium Track', width: '', price: '' }]);
  }
  function updateAcc(id: string, patch: Partial<AccRow>) {
    setAccRows((r) => r.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }
  function addCurtainTracksFromMeasurement() {
    const curtains=items.filter(i=>i.product_type==='curtains' && Number(i.width)>0 && i.fabric_type!=='Sheer');
    if(!curtains.length){toast('Add Main Curtain measurement first');return;}
    setAccRows(prev=>{
      const next=[...prev];
      for(const curtain of curtains){
        const width=String(curtain.width||''); const area=curtain.area_name||'';
        const hasMain=next.some(r=>r.area===area && r.trackType!=='Sheer Track' && Number(r.width)>0);
        const hasSheer=next.some(r=>r.area===area && r.trackType==='Sheer Track');
        if(!hasMain) next.push({id:uid(),area,trackType:'Aluminium Track',width,price:''});
        const hasSheerCurtain=items.some(i=>i.product_type==='curtains' && i.area_name===area && i.type==='Sheer');
        if(hasSheerCurtain&&!hasSheer) next.push({id:uid(),area,trackType:'Sheer Track',width,price:''});
      }
      return next;
    });
    toast('All curtain track sizes copied automatically');
  }
  function addSheerTrack() {
    const main=[...accRows].reverse().find(r=>r.trackType.toLowerCase()!=='sheer track' && Number(r.width)>0);
    if(!main){toast('Add Main Track width first');return;}
    setAccRows(r=>[...r,{id:uid(),area:main.area,trackType:'Sheer Track',width:main.width,price:''}]);
    toast('Sheer Track size copied from Main Track');
  }

  async function addReferencePhoto(source: 'camera' | 'gallery') {
    const permission = source === 'camera' ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) { Alert.alert('Permission required', source === 'camera' ? 'Camera permission is required.' : 'Photo permission is required.'); return; }
    const result = source === 'camera'
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ImagePicker.MediaTypeOptions.Images, allowsEditing: false, quality: 0.5, base64: true })
      : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ImagePicker.MediaTypeOptions.Images, allowsEditing: false, quality: 0.5, base64: true });
    if (result.canceled || !result.assets[0]?.base64) return;
    const asset=result.assets[0];
    const firstArea=items[0]?.area_name || accRows[0]?.area || '';
    setReferencePhotos(rows=>[...rows,{id:uid(),area_name:firstArea,label:'Material / Track',data_uri:`data:${asset.mimeType || 'image/jpeg'};base64,${asset.base64}`}]);
  }
  function updateReference(id:string, patch:Partial<MaterialReferencePhoto>){ setReferencePhotos(rows=>rows.map(r=>r.id===id?{...r,...patch}:r)); }

  async function persistDrafts() {
    if (!customer) return;
    const accDraft: Accessory[] = accRows.map((r) => ({
      id: r.id,
      customer_id: customer.id,
      area_name: r.area,
      track_type: r.trackType,
      width: Number(r.width) || 0,
      quantity: accQty(r),
      price: Number(r.price) || 0,
      total: accTotal(r),
    }));
    const { saveAccessories } = await import('../../src/services/measurementService');
    await saveAccessories(customer.id, accDraft);
    await saveChargesDraft(customer.id, bundle.charges);
    await AsyncStorage.setItem(`cd_reference_photos_draft_${customer.id}`, JSON.stringify(referencePhotos));
  }

  async function save(status: 'draft' | 'sent'): Promise<Quotation | null> {
    if (!customer) {
      toast('No customer selected');
      return null;
    }
    if (items.length === 0 && accRows.length === 0) {
      toast('Add measurements or accessories first');
      return null;
    }
    setSaving(true);
    try {
      const num = await nextQuotationNumber();
      const accessories: Accessory[] = accRows.map((r) => ({
        id: r.id,
        customer_id: customer.id,
        area_name: r.area,
        track_type: r.trackType,
        width: Number(r.width) || 0,
        quantity: accQty(r),
        price: Number(r.price) || 0,
        total: accTotal(r),
      }));
      const otherChargesTotal = otherChargesTotalFrom(bundle.totals);
      const q = await saveQuotation({
        quotation_number: num,
        customer,
        items,
        accessories,
        charges: bundle.charges,
        subtotal: round2(subtotal),
        accessories_total: round2(accessoriesTotal),
        other_charges: otherChargesTotal,
        discount: bundle.totals.discount,
        grand_total: grandTotal,
        status,
        reference_photos: referencePhotos,
      });
      const { commitQuotation } = await import('../../src/services/quotationService');
      await commitQuotation(q, customer.id);
      return q;
    } finally {
      setSaving(false);
    }
  }

  async function onSaveDraft() {
    await persistDrafts();
    const q = await save('draft');
    if (q) {
      toast(`Quotation ${q.quotation_number} saved as draft`);
      router.replace(`/quotation/${q.id}`);
    }
  }

  async function onFinalize() {
    await persistDrafts();
    const q = await save('sent');
    if (q) {
      toast(`Quotation ${q.quotation_number} created`);
      router.replace(`/quotation/${q.id}`);
    }
  }

  async function onSavePreview() {
    if (saving) return;
    if (!customer) {
      toast('No customer selected');
      return;
    }
    if (items.length === 0 && accRows.length === 0) {
      toast('Add measurements or accessories first');
      return;
    }

    setSaving(true);
    try {
      await persistDrafts();
      const accessories: Accessory[] = accRows.map((r) => ({
        id: r.id,
        customer_id: customer.id,
        area_name: r.area,
        track_type: r.trackType,
        width: Number(r.width) || 0,
        quantity: accQty(r),
        price: Number(r.price) || 0,
        total: accTotal(r),
      }));
      const otherChargesTotal = otherChargesTotalFrom(bundle.totals);
      const num = await nextQuotationNumber();
      const q = await saveQuotation({
        quotation_number: num,
        customer,
        items,
        accessories,
        charges: bundle.charges,
        subtotal: round2(subtotal),
        accessories_total: round2(accessoriesTotal),
        other_charges: otherChargesTotal,
        discount: bundle.totals.discount,
        grand_total: grandTotal,
        status: 'draft',
        reference_photos: referencePhotos,
      });

      // The quotation is already safely stored locally. A secondary measurement
      // archive/sync error must not prevent the user from opening its preview.
      let commitWarning = '';
      try {
        const { commitQuotation } = await import('../../src/services/quotationService');
        await commitQuotation(q, customer.id);
      } catch (commitError) {
        commitWarning = commitError instanceof Error ? commitError.message : String(commitError);
      }

      router.replace(`/quotation/preview?id=${encodeURIComponent(q.id)}`);
      if (commitWarning) {
        toast(`Quotation saved; measurement archive needs attention: ${commitWarning}`);
      } else {
        toast(`Quotation ${q.quotation_number} ready for preview`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      Alert.alert('Generate quotation failed', message || 'Unknown error', [{ text: 'OK' }]);
    } finally {
      setSaving(false);
    }
  }

  return (
    <ScrollView style={styles.root} contentContainerStyle={{ padding: 16, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
      <Text style={styles.title}>Create Quotation</Text>
      <Text style={styles.sub}>{customer ? `${customer.name} · ${customer.phone}` : 'Loading…'}</Text>

      <Card style={{ marginTop: 14 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
          <View>
            <Text style={styles.qLabel}>Quotation Number</Text>
            <Text style={styles.qNumber}>{qNumber || 'CD-…'}</Text>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <Text style={styles.qLabel}>Grand Total</Text>
            <Text style={styles.grandPreview}>{formatINR(grandTotal)}</Text>
          </View>
        </View>
      </Card>

      <SectionTitle>
        <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>Products ({items.length})</Text>
      </SectionTitle>
      {items.length === 0 ? (
        <Card>
          <Text style={styles.note}>No measurements yet. Add them from the measurement screen.</Text>
          <Button title="Go to Measurements" icon="resize" variant="accent" onPress={() => router.push(`/measurement/new?customerId=${customer?.id ?? ''}`)} />
        </Card>
      ) : (
        items.map((it, i) => {
          const def = getProduct(it.product_type);
          const colLabel = quantityColumnLabel(it.product_type);
          const unitLabel = colLabel === 'Qty' ? `Qty (${def.qtyUnit})` : colLabel;
          return (
            <View key={it.id} style={styles.lineRow}>
              <Text style={styles.lineText}>{i + 1}. {it.area_name} — {def.name}{it.product_type==='curtains'&&it.fabric_type ? ` with ${it.fabric_type}` : ''} · {unitLabel} {it.quantity}{mosquitoMetaText(it) ? ` · ${mosquitoMetaText(it)}` : ''}</Text>
              <Text style={styles.lineTotal}>{formatINR(it.total, false)}</Text>
            </View>
          );
        })
      )}


      <SectionTitle>
        <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>Material Reference Photos (Optional)</Text>
      </SectionTitle>
      <Card>
        <Text style={styles.note}>Optional. Photos are compressed automatically and printed from Page 2 onwards with Area Name.</Text>
        <View style={{flexDirection:'row',gap:8,marginBottom:10}}>
          <Button title="Camera" icon="camera-outline" variant="outline" style={{flex:1}} onPress={()=>addReferencePhoto('camera')} />
          <Button title="Gallery" icon="images-outline" variant="outline" style={{flex:1}} onPress={()=>addReferencePhoto('gallery')} />
        </View>
        {referencePhotos.map((photo)=><View key={photo.id} style={{marginTop:10,borderTopWidth:1,borderTopColor:colors.border,paddingTop:10}}>
          <Image source={{uri:photo.data_uri}} style={{width:'100%',height:150,borderRadius:12,resizeMode:'cover',marginBottom:8}} />
          <Field label="Area Name" value={photo.area_name} onChangeText={t=>updateReference(photo.id,{area_name:t})} placeholder="e.g. Hall" />
          <Field label="Reference Type" value={photo.label} onChangeText={t=>updateReference(photo.id,{label:t})} placeholder="e.g. Curtain Fabric / Track" />
          <Button title="Remove Photo" icon="trash-outline" variant="ghost" onPress={()=>setReferencePhotos(rows=>rows.filter(r=>r.id!==photo.id))} />
        </View>)}
      </Card>

      <SectionTitle>
        <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>Accessories</Text>
      </SectionTitle>
      {accRows.map((row) => (
        <Card key={row.id} style={{ marginBottom: 10 }}>
          <View style={styles.rowHead}>
            <Text style={styles.rowTitle}>Accessory</Text>
            <View style={{ flexDirection: 'row', gap: 12 }}>
              <Text style={styles.miniTotal}>Qty / R.ft {accQty(row)} · {formatINR(accTotal(row))}</Text>
              <Text onPress={() => setAccRows((r) => r.filter((x) => x.id !== row.id))} style={{ color: colors.danger, fontWeight: '800' }}>✕</Text>
            </View>
          </View>
          <Field label="Area Name" value={row.area} onChangeText={(t) => updateAcc(row.id, { area: t })} placeholder="e.g. Living Room" />
          <Field label="Track Type" value={row.trackType} onChangeText={(t) => updateAcc(row.id, { trackType: t })} />
          <View style={{ flexDirection: 'row' }}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Field label="Curtain Width (in)" value={row.width} onChangeText={(t) => updateAcc(row.id, { width: numericInput(t) })} keyboardType="numeric" />
            </View>
            <View style={{ flex: 1 }}>
              <Field label="Price (₹)" value={row.price} onChangeText={(t) => updateAcc(row.id, { price: numericInput(t) })} keyboardType="numeric" />
            </View>
          </View>
          <Text style={styles.formulaNote}>Quantity / R.ft = Width / 12 (auto)</Text>
        </Card>
      ))}
      <Card style={{marginTop:10}}><View style={{flexDirection:'row',justifyContent:'space-between',alignItems:'center'}}><View style={{flex:1}}><Text style={{fontSize:15,fontWeight:'900',color:colors.navy}}>Smart Curtain Combo</Text><Text style={styles.formulaNote}>Main Curtain → Main Track · Sheer → Sheer Track · Stitching qty auto</Text></View><Ionicons name="sparkles" size={22} color={colors.orange}/></View><View style={{gap:8,marginTop:10}}><Button title="Auto Add Tracks for All Curtains" icon="sparkles" variant="accent" onPress={addCurtainTracksFromMeasurement} /><Button title="+ Add Accessory Row" icon="add" variant="outline" onPress={addAccRow} /><Button title="+ Sheer Track · Copy Main Track Size" icon="copy-outline" variant="outline" onPress={addSheerTrack} /></View></Card>

      <SectionTitle>
        <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>Other Charges</Text>
      </SectionTitle>
      <Card>
        <Text style={styles.chargeTitle}>Fitting (per window)</Text>
        <View style={{ flexDirection: 'row' }}>
          <View style={{ flex: 1, marginRight: 8 }}>
            <Field label="No. of Windows" value={charges.fittingWindows} onChangeText={(t) => setCharges({ ...charges, fittingWindows: numericInput(t, false) })} keyboardType="numeric" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label="Price / Window" value={charges.fittingPrice} onChangeText={(t) => setCharges({ ...charges, fittingPrice: numericInput(t) })} keyboardType="numeric" />
          </View>
        </View>
        <Field label="Fitting — Description" value={charges.fittingDesc} onChangeText={(t) => setCharges({ ...charges, fittingDesc: t })} placeholder="Fitting Charges" />
        <Text style={styles.formulaNote}>Total = Windows × Price = {formatINR(bundle.totals.fitting)}</Text>

        <Text style={styles.chargeTitle}>Stitching</Text>
        <View style={styles.partsBox}>
          <Text style={styles.partsLabel}>Curtain Parts</Text>
          <Text style={styles.partsValue}>{curtainParts}</Text>
          <Text style={styles.partsHint}>From Curtain Measurements · decimal supported</Text>
        </View>
        <View style={{ flexDirection: 'row' }}>
          <View style={{ flex: 1, marginRight: 8 }}>
            <Field label="Stitching Qty (Part)" value={String(curtainParts)} editable={false} onChangeText={() => {}} />
          </View>
          <View style={{ flex: 1 }}>
            <Field label="Stitching Price / Part" value={charges.stitchingPrice} onChangeText={(t) => setCharges({ ...charges, stitchingPrice: numericInput(t) })} keyboardType="numeric" />
          </View>
        </View>
        <Field label="Stitching — Description" value={charges.stitchingDesc} onChangeText={(t) => setCharges({ ...charges, stitchingDesc: t })} placeholder="Stitching Charges" />
        <Text style={styles.formulaNote}>
          Total = {curtainParts} Part × {charges.stitchingPrice || 0} = {formatINR(bundle.totals.stitching)}
        </Text>

        <Text style={styles.chargeTitle}>Transport</Text>
        <Field label="Transport — Description" value={charges.transportDesc} onChangeText={(t) => setCharges({ ...charges, transportDesc: t })} placeholder="Transport Charges" />
        <Field label="Transport Charges (₹)" value={charges.transport} onChangeText={(t) => setCharges({ ...charges, transport: numericInput(t) })} keyboardType="numeric" />

        <Text style={styles.chargeTitle}>Additional</Text>
        <Field label="Description" value={charges.additionalDesc} onChangeText={(t) => setCharges({ ...charges, additionalDesc: t })} placeholder="e.g. Material handling" />
        <Field label="Additional Charges (₹)" value={charges.additionalAmount} onChangeText={(t) => setCharges({ ...charges, additionalAmount: numericInput(t) })} keyboardType="numeric" />

        <Text style={styles.formulaNote}>Fabric and lining rates are entered together in the final Rate & Amount section below.</Text>

        <Text style={styles.chargeTitle}>Fabric Quantity Summary</Text>
        {mainFabricTotals.length || sheerFabricTotals.length ? (
          <View style={{ backgroundColor: colors.chipBg, borderRadius: 12, padding: 12, marginTop: 6, marginBottom: 8 }}>
            {mainFabricTotals.map((f, index) => (
              <View key={`main-${index}`} style={styles.sumRow}>
                <Text style={styles.sumLbl}>Main · {f.name}</Text>
                <Text style={styles.sumVal}>{f.quantity.toFixed(2)} mtr</Text>
              </View>
            ))}
            {sheerFabricTotals.map((f, index) => (
              <View key={`sheer-${index}`} style={styles.sumRow}>
                <Text style={styles.sumLbl}>Sheer · {f.name}</Text>
                <Text style={styles.sumVal}>{f.quantity.toFixed(2)} mtr</Text>
              </View>
            ))}
            <Text style={styles.formulaNote}>Same fabric name measurements are combined. Different fabric names are shown separately.</Text>
          </View>
        ) : <Text style={styles.formulaNote}>No fabric details entered yet — add fabric names in Measurements.</Text>}
        {fabricNote ? (
          <Text onPress={() => setCharges({ ...charges, additionalDesc: fabricNote })} style={styles.resetInline}>
            Copy fabric summary to Additional description
          </Text>
        ) : null}
        <Field label="Discount — Description" value={charges.discDesc} onChangeText={(t) => setCharges({ ...charges, discDesc: t })} placeholder="Discount" />

        <View style={styles.extraHead}>
          <Text style={styles.chargeTitle}>Extra Charges (individual)</Text>
          <Text style={styles.extraSum}>total {formatINR(bundle.totals.extras)}</Text>
        </View>
        {charges.extras.length === 0 ? (
          <Text style={styles.formulaNote}>
            No extra charges yet. Add a row to bill any other item with its own label and amount.
          </Text>
        ) : (
          charges.extras.map((row, i) => (
            <View key={row.id} style={styles.extraRow}>
              <View style={{ flex: 1, marginRight: 8 }}>
                <Field
                  label={`Extra ${i + 1} — Description`}
                  value={row.description}
                  onChangeText={(t) => updExtra(row.id, { description: t })}
                  placeholder="e.g. Packing, Rod bending, Tax"
                />
              </View>
              <View style={{ flex: 0.65, marginRight: 8 }}>
                <Field
                  label="Quantity"
                  value={row.quantity}
                  onChangeText={(t) => updExtra(row.id, { quantity: numericInput(t) })}
                  keyboardType="numeric"
                />
              </View>
              <View style={{ flex: 1 }}>
                <Field
                  label="Price (₹)"
                  value={row.amount}
                  onChangeText={(t) => updExtra(row.id, { amount: numericInput(t) })}
                  keyboardType="numeric"
                />
              </View>
              <Text onPress={() => removeExtra(row.id)} style={styles.extraDel}>✕</Text>
            </View>
          ))
        )}
        <Button title="+ Add Extra Charge" icon="add" variant="outline" onPress={addExtra} />

        <Text style={styles.chargeTitle}>Discount</Text>
        <Field label="Discount (₹)" value={charges.discount} onChangeText={(t) => setCharges({ ...charges, discount: numericInput(t) })} keyboardType="numeric" />
      </Card>

      <SectionTitle>
        <Text style={{ fontSize: 16, fontWeight: '800', color: colors.text }}>Final Rate & Amount</Text>
      </SectionTitle>
      <Card>
        <Text style={styles.chargeTitle}>Fabric Rates — Common Rate by Fabric</Text>
        <Text style={styles.formulaNote}>ஒரே fabric name பயன்படுத்திய rooms-க்கு common rate apply ஆகும். கீழே தனி item rate மாற்றினால் அந்த room மட்டும் override ஆகும்.</Text>
        {[...mainFabricTotals.map(f => ({ ...f, layer: 'Main' as const })), ...sheerFabricTotals.map(f => ({ ...f, layer: 'Sheer' as const }))].map(group => {
          const matched = items.filter(item => item.product_type === 'curtains' && (group.layer === 'Sheer' ? item.type === 'Sheer' : item.type !== 'Sheer') && (item.fabric_type ?? '').trim().toLocaleLowerCase() === group.name.trim().toLocaleLowerCase());
          const commonRate = matched[0]?.price ?? 0;
          return <View key={group.layer + group.name} style={{ backgroundColor: colors.chipBg, borderRadius: 10, padding: 10, marginTop: 9 }}>
            <Text style={{ color: colors.navy, fontWeight: '800', marginBottom: 4 }}>{group.layer} Fabric — {group.name}</Text>
            <Text style={styles.formulaNote}>Total required: {group.quantity.toFixed(2)} mtr</Text>
            <Field label="Common Fabric Rate / mtr (₹)" value={fabricCommonRates[group.layer + '|' + group.name.trim().toLocaleLowerCase()] ?? String(commonRate)} onChangeText={v => applyFabricGroupRate(group.name, group.layer, v)} keyboardType="decimal-pad" placeholder="Enter common rate"/>
            {matched.map(item => <View key={item.id} style={{ marginTop: 5 }}>
              <Field label={`${item.area_name || 'Room'} — Individual Rate Override / mtr (₹)`} value={String(item.price ?? '')} onChangeText={v => updateFabricItemRate(item.id, v)} keyboardType="decimal-pad"/>
              <Text style={styles.formulaNote}>{Number(item.quantity || 0).toFixed(2)} mtr × ₹{Number(item.price || 0).toFixed(2)} = {formatINR(calculateTotal(item.quantity, item.price))}</Text>
            </View>)}
          </View>;
        })}
        {!mainFabricTotals.length && !sheerFabricTotals.length ? <Text style={styles.formulaNote}>Fabric name enter செய்த curtain items இங்கே வரும்.</Text> : null}

        {liningItems.length ? <>
          <Text style={[styles.chargeTitle, { marginTop: 16 }]}>Lining Rate — Common Rate</Text>
          <Text style={styles.formulaNote}>இந்த rate எல்லா Semi / Blackout lining items-க்கும் apply ஆகும். Room-wise rate தனியாக மாற்றலாம்.</Text>
          <Field label="Common Lining Rate / mtr (₹)" value={commonLiningRate !== '' ? commonLiningRate : String(liningItems[0]?.lining_price ?? 0)} onChangeText={applyCommonLiningRate} keyboardType="decimal-pad" placeholder="Enter common lining rate"/>
          {liningItems.map(item => {
            const qty = Number(item.lining_quantity ?? item.quantity) || 0;
            const rate = Number(item.lining_price) || 0;
            return <View key={item.id} style={{ backgroundColor: colors.chipBg, borderRadius: 10, padding: 10, marginTop: 8 }}>
              <Text style={{ color: colors.navy, fontWeight: '800', marginBottom: 5 }}>{item.lining_type} — {item.area_name || 'Curtain'}</Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <View style={{ flex: 1 }}><Field label="Required (mtr)" value={qty.toFixed(2)} editable={false} onChangeText={() => {}}/></View>
                <View style={{ flex: 1 }}><Field label="Individual Rate Override (₹ / mtr)" value={String(item.lining_price ?? '')} onChangeText={v => updateLiningItemRate(item.id, v)} keyboardType="decimal-pad"/></View>
              </View>
              <Text style={styles.formulaNote}>{qty.toFixed(2)} mtr × ₹{rate.toFixed(2)} = {formatINR(calculateTotal(qty, rate))}</Text>
            </View>;
          })}
        </> : null}
      </Card>

      <Card style={{ marginTop: 14 }}>
        <Text style={styles.section}>Total Summary</Text>
        <View style={styles.sumRow}><Text style={styles.sumLbl}>Products Subtotal</Text><Text style={styles.sumVal}>{formatINR(subtotal)}</Text></View>
        <View style={styles.sumRow}><Text style={styles.sumLbl}>Accessories Total</Text><Text style={styles.sumVal}>{formatINR(accessoriesTotal)}</Text></View>
        <View style={styles.sumRow}><Text style={styles.sumLbl}>Fitting</Text><Text style={styles.sumVal}>{formatINR(bundle.totals.fitting)}</Text></View>
        <View style={styles.sumRow}><Text style={styles.sumLbl}>Stitching</Text><Text style={styles.sumVal}>{formatINR(bundle.totals.stitching)}</Text></View>
        <View style={styles.sumRow}><Text style={styles.sumLbl}>Transport</Text><Text style={styles.sumVal}>{formatINR(bundle.totals.transport)}</Text></View>
        <View style={styles.sumRow}><Text style={styles.sumLbl}>Additional</Text><Text style={styles.sumVal}>{formatINR(bundle.totals.additional)}</Text></View>
        {bundle.totals.extras > 0 ? (
          <View style={styles.sumRow}><Text style={styles.sumLbl}>Extra Charges</Text><Text style={styles.sumVal}>{formatINR(bundle.totals.extras)}</Text></View>
        ) : null}
        <View style={styles.sumRow}><Text style={[styles.sumLbl, { color: colors.success }]}>Discount</Text><Text style={[styles.sumVal, { color: colors.success }]}>- {formatINR(bundle.totals.discount)}</Text></View>
        <View style={[styles.sumRow, { borderTopWidth: 2, borderTopColor: colors.navy, paddingTop: 10, marginTop: 6 }]}>
          <Text style={styles.grandLbl}>GRAND TOTAL</Text>
          <Text style={styles.grandVal}>{formatINR(grandTotal)}</Text>
        </View>
      </Card>

      <View style={{ gap: 10, marginTop: 18 }}>
        <Button title="Generate Quotation & Preview" icon="document-text" variant="accent" onPress={onSavePreview} disabled={saving} />
        <Button title="Save as Draft" icon="save-outline" onPress={onSaveDraft} disabled={saving} />
        <Button title="Save & Mark as Sent" icon="send-outline" onPress={onFinalize} disabled={saving} />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  title: { fontSize: 24, fontWeight: '900', color: colors.navy },
  sub: { color: colors.textMuted, fontSize: 13.5, marginTop: 4 },
  qLabel: { fontSize: 11, color: colors.textMuted, fontWeight: '700', letterSpacing: 0.5 },
  qNumber: { fontSize: 19, fontWeight: '900', color: colors.navy, marginTop: 2 },
  grandPreview: { fontSize: 19, fontWeight: '900', color: colors.orange },
  note: { color: colors.textMuted, marginBottom: 10 },
  lineRow: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#fff', borderRadius: 10, padding: 12, marginBottom: 6 },
  lineText: { flex: 1, color: colors.textDark, fontSize: 13, marginRight: 8 },
  lineTotal: { fontWeight: '800', color: colors.navy },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8, alignItems: 'center' },
  rowTitle: { fontWeight: '800', color: colors.navy },
  miniTotal: { color: colors.textMuted, fontSize: 12, fontWeight: '700' },
  formulaNote: { fontSize: 11.5, color: '#C77700', marginTop: 2, marginBottom: 8, fontWeight: '600' },
  chargeTitle: { fontWeight: '800', color: colors.navy, marginTop: 10, marginBottom: 4, fontSize: 13.5 },
  partsBox: { backgroundColor: colors.chipBg, borderRadius: 12, padding: 12, marginBottom: 10 },
  partsLabel: { fontSize: 11.5, color: colors.textMuted, fontWeight: '700' },
  partsValue: { fontSize: 22, color: colors.navy, fontWeight: '900', marginTop: 2 },
  partsHint: { fontSize: 11, color: colors.textMuted, marginTop: 2 },
  extraHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: 10 },
  extraSum: { color: colors.orange, fontWeight: '800', fontSize: 12.5, marginBottom: 4 },
  extraRow: { flexDirection: 'row', alignItems: 'flex-end' },
  extraDel: { color: colors.danger, fontWeight: '800', paddingBottom: 14, paddingLeft: 6 },
  resetInline: { color: colors.navy, fontWeight: '800', fontSize: 12, backgroundColor: colors.chipBg, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 10, marginBottom: 8 },
  rateChip:{paddingHorizontal:12,paddingVertical:8,borderRadius:999,backgroundColor:'#E9EDF4'},rateChipOn:{backgroundColor:colors.navy},rateChipText:{fontSize:12,fontWeight:'700',color:colors.textMuted},rateChipTextOn:{color:'#fff'},rateRow:{flexDirection:'row',alignItems:'center',paddingVertical:9,borderBottomWidth:1,borderBottomColor:'#EEF1F5'},rateName:{fontWeight:'800',color:colors.textDark,fontSize:13},rateMeta:{fontSize:11,color:colors.textMuted,marginTop:2},ratePrice:{fontWeight:'900',color:colors.orange},
  section: { fontSize: 15, fontWeight: '800', color: colors.text, marginBottom: 8 },
  sumRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  sumLbl: { color: colors.textMuted, fontSize: 13.5 },
  sumVal: { fontWeight: '700', color: colors.textDark, fontSize: 13.5 },
  grandLbl: { fontWeight: '900', color: colors.navy, fontSize: 15 },
  grandVal: { fontWeight: '900', color: colors.red, fontSize: 17 },
});
