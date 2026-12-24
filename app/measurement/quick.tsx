import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Button, Card, ChipGroup, Field } from '../../src/components/common';
import { toast } from '../../src/components/common/ui';
import { colors } from '../../src/constants/colors';
import { PRODUCTS, getProduct, type ProductKey } from '../../src/constants/products';
import { getCustomer } from '../../src/services/customerService';
import { calculateCurtainQty, calculateSquareFeet, calculateSquareFeetMm, calculateWallpaperQty, calculateAccessories, round2 } from '../../src/utils/calculations';
import { numericInput } from '../../src/utils/validation';
import type { Customer } from '../../src/types/customer';
import type { Measurement } from '../../src/types/measurement';

type QuickRow = {
  id: string;
  product: ProductKey;
  area: string;
  type: string;
  width: string;
  height: string;
  part: string;
  unit: 'inch' | 'mm';
  manualQty: string;
};

const uid = () => `quick-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const QUICK_KEY = (customerId: string) => `cd_quick_measurement_pad_${customerId}`;

function getQty(row: QuickRow): number {
  const def = getProduct(row.product);
  const w = Number(row.width) || 0;
  const h = Number(row.height) || 0;
  if (row.product === 'curtains') return calculateCurtainQty(row.part, h);
  if (row.product === 'blinds' && row.type.toLowerCase() === 'roman') return Math.max(0, Number(row.manualQty) || 0);
  if (row.product === 'mosquito_net') {
    if (row.type.toLowerCase() === 'velcro net') {
      const factor = row.unit === 'mm' ? 25.4 : 1;
      return Math.ceil((((w / factor + 2) * (h / factor + 2)) / 144));
    }
    return row.unit === 'mm' ? calculateSquareFeetMm(w, h) : calculateSquareFeet(w, h);
  }
  if (row.product === 'blinds' && row.unit === 'mm') return calculateSquareFeetMm(w, h);
  if (row.product === 'wallpaper') return calculateWallpaperQty(w, h, false, row.type === 'Normal Wallpaper' ? 'Normal Wallpaper' : 'Customize').qty;
  if (def.formula === 'linear_meter') return round2(w);
  if (def.formula === 'accessories') return calculateAccessories(w);
  return calculateSquareFeet(w, h);
}

export default function QuickMeasurementPad() {
  const params = useLocalSearchParams<{ customerId?: string }>();
  const customerId = String(params.customerId || '');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [rows, setRows] = useState<QuickRow[]>([]);
  const [active, setActive] = useState<QuickRow>({
    id: uid(), product: 'curtains', area: '', type: 'Main', width: '', height: '', part: '2', unit: 'inch', manualQty: '',
  });
  const [saved, setSaved] = useState(true);
  const hydrated = useRef(false);

  useFocusEffect(useCallback(() => {
    let mounted = true;
    (async () => {
      if (!customerId) { router.back(); return; }
      const [c, raw] = await Promise.all([getCustomer(customerId), AsyncStorage.getItem(QUICK_KEY(customerId))]);
      if (!mounted) return;
      setCustomer(c);
      try { setRows(raw ? JSON.parse(raw) as QuickRow[] : []); } catch { setRows([]); }
      hydrated.current = true;
    })();
    return () => { mounted = false; };
  }, [customerId]));

  useEffect(() => {
    if (!hydrated.current || !customerId) return;
    setSaved(false);
    const timer = setTimeout(async () => {
      try {
        await AsyncStorage.setItem(QUICK_KEY(customerId), JSON.stringify(rows));
        setSaved(true);
      } catch { toast('Could not save rough measurements'); }
    }, 250);
    return () => clearTimeout(timer);
  }, [rows, customerId]);

  const activeQty = useMemo(() => getQty(active), [active]);
  const activeDef = getProduct(active.product);

  function selectProduct(product: ProductKey) {
    const def = getProduct(product);
    setActive(r => ({ ...r, product, type: def.typeOptions[0] || '', width: '', height: '', part: product === 'curtains' ? '2' : '', manualQty: '' }));
  }

  function addEntry() {
    if (!active.area.trim()) { toast('Enter Area / Room name'); return; }
    if (!(Number(active.width) > 0)) { toast('Enter a valid Width / Quantity'); return; }
    if (activeDef.usesHeight && !(Number(active.height) > 0)) { toast('Enter a valid Height'); return; }
    if (active.product === 'curtains' && !(Number(active.part) > 0)) { toast('Enter curtain Part count'); return; }
    if (active.product === 'blinds' && active.type.toLowerCase() === 'roman' && !(Number(active.manualQty) > 0)) { toast('Enter Roman fabric metres'); return; }
    setRows(current => [...current, { ...active, id: uid(), area: active.area.trim() }]);
    setActive(r => ({ ...r, id: uid(), area: '', width: '', height: '', manualQty: '' }));
    toast('Rough measurement added');
  }

  function removeEntry(id: string) {
    Alert.alert('Remove rough entry?', 'Only this rough note row will be removed.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => setRows(current => current.filter(r => r.id !== id)) },
    ]);
  }

  async function useInQuotation() {
    if (!rows.length) { toast('Add at least one rough measurement'); return; }
    const invalid = rows.find(r => !r.area.trim() || !(getQty(r) > 0));
    if (invalid) { toast(`Check ${invalid.area || 'an entry'} — measurement is incomplete`); return; }
    const draft: Measurement[] = rows.map(r => {
      const def = getProduct(r.product);
      const quantity = getQty(r);
      return {
        id: r.id,
        customer_id: customerId,
        product_type: r.product,
        area_name: r.area,
        type: r.type,
        part: Number(r.part) || 0,
        measurement_unit: r.unit,
        gst_percent: 0,
        width: Number(r.width) || 0,
        height: def.usesHeight ? Number(r.height) || 0 : 0,
        quantity,
        price: 0,
        total: 0,
        fabric_type: '',
        fabric_area: 0,
        fabric_quantity_mtr: 0,
      };
    });
    // Keep the original rough pad untouched; write a separate quotation draft.
    await AsyncStorage.setItem(`cd_meas_draft_${customerId}`, JSON.stringify(draft));
    await AsyncStorage.setItem(`cd_acc_draft_${customerId}`, JSON.stringify([]));
    toast('Measurements ready — opening quotation');
    router.replace(`/quotation/new?customerId=${customerId}` as never);
  }

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}><Ionicons name="arrow-back" size={22} color={colors.navy}/></TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Quick Measurement Pad</Text>
          <Text style={styles.sub}>{customer?.name || 'Loading customer…'} · {saved ? 'Auto-saved' : 'Saving…'}</Text>
        </View>
        <Ionicons name="clipboard-outline" size={25} color={colors.orange}/>
      </View>

      <Card style={styles.info}>
        <Text style={styles.infoTitle}>Rough entry first. Quotation later.</Text>
        <Text style={styles.infoText}>Room name, product and measurements மட்டும் enter பண்ணுங்கள். Rates and fabric details can be completed in the quotation.</Text>
      </Card>

      <Card style={styles.card}>
        <Text style={styles.section}>1. Product</Text>
        <View style={styles.products}>
          {PRODUCTS.filter(p => p.key !== 'accessories').map(p => (
            <TouchableOpacity key={p.key} onPress={() => selectProduct(p.key)} style={[styles.product, active.product === p.key && styles.productActive]}>
              <Ionicons name={p.icon as never} size={17} color={active.product === p.key ? '#fff' : colors.navy}/>
              <Text style={[styles.productText, active.product === p.key && styles.productTextActive]}>{p.name}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {activeDef.typeOptions.length > 0 && <>
          <Text style={styles.label}>{activeDef.typeLabel || 'Type'}</Text>
          <ChipGroup options={activeDef.typeOptions} selected={active.type} onSelect={v => setActive(r => ({ ...r, type: v }))}/>
        </>}

        <Text style={styles.section}>2. Room & size</Text>
        <Field label="Area / Room Name" value={active.area} onChangeText={v => setActive(r => ({ ...r, area: v }))} placeholder="e.g. Hall Main Window"/>
        {active.product === 'curtains' && <Field label="Part Count" value={active.part} onChangeText={v => setActive(r => ({ ...r, part: numericInput(v) }))} keyboardType="decimal-pad" placeholder="e.g. 2"/>}
        {active.product === 'blinds' && active.type.toLowerCase() === 'roman' ? (
          <Field label="Fabric Required (metres)" value={active.manualQty} onChangeText={v => setActive(r => ({ ...r, manualQty: numericInput(v) }))} keyboardType="decimal-pad" placeholder="e.g. 4.5"/>
        ) : <>
          <View style={styles.two}>
            <View style={{ flex: 1 }}><Field label={activeDef.formula === 'linear_meter' ? 'Quantity (metres)' : 'Width'} value={active.width} onChangeText={v => setActive(r => ({ ...r, width: numericInput(v) }))} keyboardType="decimal-pad" placeholder="Width / Qty"/></View>
            {activeDef.usesHeight && <View style={{ flex: 1 }}><Field label="Height" value={active.height} onChangeText={v => setActive(r => ({ ...r, height: numericInput(v) }))} keyboardType="decimal-pad" placeholder="Height"/></View>}
          </View>
          {(active.product === 'blinds' || active.product === 'mosquito_net') && <View style={styles.unitRow}><Text style={styles.label}>Measurement Unit</Text><ChipGroup options={['inch', 'mm']} selected={active.unit} onSelect={v => setActive(r => ({ ...r, unit: v as 'inch' | 'mm' }))}/></View>}
        </>}
        <View style={styles.calc}>
          <Text style={styles.calcLabel}>ESTIMATED QUANTITY</Text>
          <Text style={styles.calcValue}>{activeQty.toFixed(2)} {activeDef.qtyUnit}</Text>
          <Text style={styles.calcHint}>Existing product calculation formula</Text>
        </View>
        <Button title="Add to Rough List" icon="add-circle-outline" onPress={addEntry} style={{ marginTop: 14 }}/>
      </Card>

      <Card style={styles.card}>
        <View style={styles.listHead}>
          <Text style={styles.section}>3. Rough Measurement List</Text>
          <Text style={styles.count}>{rows.length} items</Text>
        </View>
        {rows.length === 0 ? <Text style={styles.empty}>No rough measurements yet.</Text> : rows.map((r, index) => (
          <View key={r.id} style={styles.entry}>
            <View style={{ flex: 1 }}>
              <Text style={styles.entryTitle}>{index + 1}. {r.area}</Text>
              <Text style={styles.entrySub}>{getProduct(r.product).name} · {r.type || 'Standard'} · {r.width}{r.height ? ` × ${r.height}` : ''} {r.unit}</Text>
              <Text style={styles.entryQty}>{getQty(r).toFixed(2)} {getProduct(r.product).qtyUnit}</Text>
            </View>
            <TouchableOpacity onPress={() => removeEntry(r.id)} style={styles.delete}><Ionicons name="trash-outline" size={19} color={colors.danger}/></TouchableOpacity>
          </View>
        ))}
        <Button title="Use These in New Quotation" icon="arrow-forward-circle-outline" onPress={useInQuotation} disabled={!rows.length} style={{ marginTop: 14 }}/>
        <Text style={styles.keepNote}>Rough notes remain saved on this device even after creating a quotation.</Text>
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  content: { padding: 16, paddingBottom: 42, gap: 14 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 2 },
  back: { width: 40, height: 40, borderRadius: 12, backgroundColor: '#E9EDF4', alignItems: 'center', justifyContent: 'center' },
  title: { color: colors.navy, fontSize: 22, fontWeight: '900' },
  sub: { color: colors.textMuted, fontSize: 12, marginTop: 3 },
  info: { backgroundColor: '#FFF8ED', borderColor: '#F3D6A8', borderWidth: 1 },
  infoTitle: { color: colors.navy, fontWeight: '900', fontSize: 14 },
  infoText: { color: colors.textMuted, fontSize: 12, lineHeight: 18, marginTop: 5 },
  card: { gap: 10 },
  section: { color: colors.navy, fontSize: 15, fontWeight: '900', marginBottom: 2 },
  products: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  product: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 9, backgroundColor: '#EEF1F6', borderWidth: 1, borderColor: '#E0E5ED' },
  productActive: { backgroundColor: colors.navy, borderColor: colors.navy },
  productText: { color: colors.navy, fontSize: 11, fontWeight: '700' },
  productTextActive: { color: '#fff' },
  label: { color: colors.textDark, fontSize: 12, fontWeight: '800', marginTop: 2 },
  two: { flexDirection: 'row', gap: 10 },
  unitRow: { gap: 5 },
  calc: { backgroundColor: '#F3F6FA', borderRadius: 12, padding: 12, marginTop: 4 },
  calcLabel: { color: colors.textMuted, fontSize: 10, fontWeight: '800', letterSpacing: 0.6 },
  calcValue: { color: colors.orange, fontSize: 23, fontWeight: '900', marginTop: 3 },
  calcHint: { color: colors.textMuted, fontSize: 10, marginTop: 2 },
  listHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  count: { color: colors.orange, fontWeight: '900', fontSize: 12 },
  empty: { color: colors.textMuted, fontSize: 12, paddingVertical: 10 },
  entry: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: '#EEF1F5', paddingVertical: 11 },
  entryTitle: { color: colors.navy, fontWeight: '800', fontSize: 13 },
  entrySub: { color: colors.textMuted, fontSize: 11, marginTop: 3 },
  entryQty: { color: colors.orange, fontSize: 12, fontWeight: '900', marginTop: 3 },
  delete: { padding: 10 },
  keepNote: { color: colors.textMuted, fontSize: 10, lineHeight: 15, marginTop: 8 },
});
