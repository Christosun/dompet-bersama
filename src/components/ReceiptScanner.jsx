import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  X, Camera, ImagePlus, ScanLine, Sparkles, Store, Trash2, Plus,
  AlertTriangle, CheckCircle, RotateCcw, Wallet, Tag, ShieldCheck,
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useConfirm } from '../contexts/ConfirmContext'
import { formatRupiah, todayStr } from '../lib/utils'
import { prepareImage, scanReceipt } from '../lib/receipt'
import Select from './Select'
import DatePicker from './DatePicker'
import { CategoryIcon } from './CategoryIcon'
import './ReceiptScanner.css'

const STATUS = [
  'Membaca struk…',
  'Mengenali item belanja…',
  'Mengelompokkan ke kategori…',
  'Menghitung total…',
]

const fmt = v => (v ? parseInt(String(v).replace(/\D/g, '') || '0', 10).toLocaleString('id-ID') : '')

/** Tombol masuk, dipakai di TransactionModal */
export function ScanEntryButton({ onClick }) {
  return (
    <button type="button" className="rs-entry" onClick={onClick}>
      <span className="rs-entry-ico"><ScanLine size={18} /></span>
      <span className="rs-entry-txt">
        <strong>Scan struk belanja</strong>
        <small>Otomatis dibagi per kategori</small>
      </span>
      <Sparkles size={15} className="rs-entry-spark" />
    </button>
  )
}

/**
 * Props:
 *  onBack()   kembali ke form manual (dirender di dalam .modal milik TransactionModal)
 *  onSaved()  dipanggil setelah transaksi tersimpan
 */
export default function ReceiptScanner({ onBack, onSaved }) {
  const { user } = useAuth()
  const toast = useToast()
  const confirm = useConfirm()

  const [categories, setCategories] = useState([])
  const [step, setStep] = useState('pick') // pick | scanning | review
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(null)
  const [zoom, setZoom] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [statusIdx, setStatusIdx] = useState(0)

  const [merchant, setMerchant] = useState('')
  const [date, setDate] = useState(todayStr())
  const [strukTotal, setStrukTotal] = useState(0)
  const [adjusted, setAdjusted] = useState(false)
  const [rows, setRows] = useState([])
  const [includeItems, setIncludeItems] = useState(true)
  const [saving, setSaving] = useState(false)

  const abortRef = useRef(null)
  const keyRef = useRef(0)
  const cameraRef = useRef(null)
  const galleryRef = useRef(null)
  const previewRef = useRef(null)

  /* ── Kategori pengeluaran (tanpa nama ganda; milik sendiri didahulukan) ── */
  useEffect(() => {
    let alive = true
    ;(async () => {
      const { data } = await supabase.from('categories').select('*').in('type', ['expense', 'both']).order('name')
      if (!alive) return
      const all = data || []
      const ordered = [...all.filter(c => c.user_id === user.id), ...all.filter(c => c.user_id !== user.id)]
      const seen = new Set()
      setCategories(ordered.filter(c => {
        const k = c.name.trim().toLowerCase()
        if (seen.has(k)) return false
        seen.add(k); return true
      }).sort((a, b) => a.name.localeCompare(b.name, 'id')))
    })()
    return () => { alive = false }
  }, [user.id])

  /* ── Bersihkan saat ditutup ── */
  useEffect(() => () => {
    abortRef.current?.abort()
    if (previewRef.current) URL.revokeObjectURL(previewRef.current)
  }, [])

  /* ── Teks status bergulir saat memindai ── */
  useEffect(() => {
    if (step !== 'scanning') return
    setStatusIdx(0)
    const t = setInterval(() => setStatusIdx(i => Math.min(i + 1, STATUS.length - 1)), 2200)
    return () => clearInterval(t)
  }, [step])

  /* ── Tempel gambar (Ctrl+V) di langkah pilih ── */
  useEffect(() => {
    if (step !== 'pick') return
    const onPaste = e => {
      const f = [...(e.clipboardData?.files || [])].find(x => x.type.startsWith('image/'))
      if (f) handleFile(f)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  })

  /* ── Escape ── */
  useEffect(() => {
    const onKey = e => {
      if (e.key !== 'Escape' || saving) return
      if (zoom) setZoom(false)
      else requestClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })

  const catMap = useMemo(() => Object.fromEntries(categories.map(c => [c.id, c])), [categories])
  const catOptions = useMemo(() => categories.map(c => ({
    value: c.id, label: c.name,
    icon: <CategoryIcon icon={c.icon} size={15} color={c.color} />,
  })), [categories])

  const sum = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const diff = strukTotal - sum
  const valid = rows.length > 0 && rows.every(r => r.categoryId && Number(r.amount) > 0)
  const barData = rows.filter(r => r.categoryId && Number(r.amount) > 0)
    .map(r => ({ key: r.key, amount: Number(r.amount), color: catMap[r.categoryId]?.color || '#6b7280', name: catMap[r.categoryId]?.name }))

  /* ── Aksi ── */
  async function requestClose() {
    if (step === 'review') {
      const ok = await confirm({
        title: 'Buang hasil scan?',
        message: 'Hasil pemindaian struk ini belum disimpan dan akan hilang.',
        confirmLabel: 'Buang',
      })
      if (!ok) return
    }
    onBack()
  }

  function setPreviewUrl(url) {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current)
    previewRef.current = url
    setPreview(url)
  }

  async function handleFile(file) {
    if (!file || step === 'scanning') return
    if (!file.type.startsWith('image/')) { setError('File harus berupa gambar (JPG, PNG, atau WebP).'); return }
    if (categories.length === 0) { setError('Kategori belum termuat, coba sesaat lagi.'); return }

    setError('')
    setStep('scanning')
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const img = await prepareImage(file)
      if (ctrl.signal.aborted) { URL.revokeObjectURL(img.previewUrl); return }
      setPreviewUrl(img.previewUrl)

      const r = await scanReceipt(img, categories, ctrl.signal)
      setMerchant(r.merchant || '')
      const future = r.date && r.date > todayStr()
      setDate(r.date && !future ? r.date : todayStr())
      setStrukTotal(r.total || 0)
      setAdjusted(!!r.adjusted)
      setRows(r.allocations.map(a => ({
        key: ++keyRef.current, categoryId: a.category_id, amount: String(a.amount), items: a.items || '',
      })))
      setStep('review')
    } catch (e) {
      if (e.name === 'AbortError') return
      setError(e.message || 'Gagal memindai struk')
      setStep('pick')
    }
  }

  function cancelScan() {
    abortRef.current?.abort()
    setStep('pick')
  }

  function retake() {
    setRows([]); setError(''); setStep('pick')
  }

  const updateRow = (key, patch) => setRows(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r)))
  const removeRow = key => setRows(rs => rs.filter(r => r.key !== key))
  const addRow = () => setRows(rs => [...rs, { key: ++keyRef.current, categoryId: '', amount: '', items: '' }])

  function matchTotal() {
    if (!rows.length || diff === 0) return
    let idx = 0
    rows.forEach((r, i) => { if ((Number(r.amount) || 0) > (Number(rows[idx].amount) || 0)) idx = i })
    const next = (Number(rows[idx].amount) || 0) + diff
    if (next <= 0) { toast.warning('Selisih terlalu besar untuk disesuaikan otomatis'); return }
    updateRow(rows[idx].key, { amount: String(next) })
  }

  async function handleSave() {
    if (!valid || saving) return
    setSaving(true)

    const merged = new Map()
    rows.forEach(r => {
      const cur = merged.get(r.categoryId) || { amount: 0, items: [] }
      cur.amount += Number(r.amount)
      if (r.items) cur.items.push(r.items)
      merged.set(r.categoryId, cur)
    })

    const base = merchant.trim() ? `${merchant.trim()} (struk)` : 'Struk belanja'
    const payload = [...merged].map(([category_id, v]) => {
      const items = includeItems ? v.items.join(', ') : ''
      return {
        user_id: user.id,
        type: 'expense',
        category_id,
        amount: v.amount,
        date,
        note: (items ? `${base}: ${items}` : base).slice(0, 240),
      }
    })

    const { error: err } = await supabase.from('transactions').insert(payload)
    setSaving(false)
    if (err) { toast.error('Gagal menyimpan: ' + err.message); return }
    toast.success(`${payload.length} transaksi dari struk berhasil disimpan`)
    onSaved()
  }

  /* ── Drag & drop ── */
  const dropProps = step === 'pick' ? {
    onDragOver: e => { e.preventDefault(); setDragOver(true) },
    onDragLeave: () => setDragOver(false),
    onDrop: e => {
      e.preventDefault(); setDragOver(false)
      const f = e.dataTransfer.files?.[0]
      if (f) handleFile(f)
    },
  } : {}

  const pick = e => { handleFile(e.target.files?.[0]); e.target.value = '' }

  // Tanpa backdrop/modal sendiri: dirender di dalam modal milik TransactionModal,
  // jadi berpindah tampilan tidak membuat layar berkedip.
  return (
    <>
      <div className="rs-view" role="group" aria-label="Scan struk belanja">
        <div className="rs-head">
          <div className="rs-head-txt">
            <h2 className="modal-title" style={{ margin: 0 }}>Scan Struk</h2>
            <div className="rs-sub">
              {step === 'pick' && 'Foto struk, kategori terisi otomatis'}
              {step === 'scanning' && 'Sedang memproses…'}
              {step === 'review' && 'Periksa hasilnya sebelum disimpan'}
            </div>
          </div>
          <button type="button" className="btn btn-icon btn-ghost" onClick={requestClose} aria-label="Tutup" disabled={saving}><X size={16} /></button>
        </div>

        {/* ═══ PILIH FOTO ═══ */}
        {step === 'pick' && (
          <div>
            {error && (
              <div className="auth-error rs-error"><AlertTriangle size={15} /><span>{error}</span></div>
            )}
            <div className={`rs-drop${dragOver ? ' is-over' : ''}`} {...dropProps}>
              <div className="rs-drop-ico"><ScanLine size={30} strokeWidth={1.6} /></div>
              <div className="rs-drop-title">Foto atau unggah struk</div>
              <p className="rs-drop-hint">Pastikan seluruh struk terlihat, terang, dan tidak buram. Di laptop, bisa seret file ke sini atau tempel dengan Ctrl+V.</p>
              <div className="rs-drop-actions">
                <button type="button" className="btn btn-primary" onClick={() => cameraRef.current?.click()}>
                  <Camera size={16} /> Ambil Foto
                </button>
                <button type="button" className="btn btn-ghost" onClick={() => galleryRef.current?.click()}>
                  <ImagePlus size={16} /> Pilih dari Galeri
                </button>
              </div>
            </div>
            <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden onChange={pick} />
            <input ref={galleryRef} type="file" accept="image/*" hidden onChange={pick} />

            <div className="rs-note">
              <ShieldCheck size={14} />
              <span>Foto hanya dikirim untuk dibaca AI dan tidak disimpan. Yang tersimpan hanya total per kategori.</span>
            </div>
            <button type="button" className="btn btn-ghost rs-full" onClick={onBack}>Input manual saja</button>
          </div>
        )}

        {/* ═══ MEMINDAI ═══ */}
        {step === 'scanning' && (
          <div>
            <div className="rs-scan">
              {preview ? <img src={preview} alt="Struk yang dipindai" /> : <div className="skeleton" style={{ position: 'absolute', inset: 0 }} />}
              <div className="rs-scan-line" />
            </div>
            <div className="rs-status" aria-live="polite">
              <Sparkles size={15} />
              <span key={statusIdx}>{STATUS[statusIdx]}</span>
            </div>
            <button type="button" className="btn btn-ghost rs-full" onClick={cancelScan}>Batal</button>
          </div>
        )}

        {/* ═══ HASIL / KONFIRMASI ═══ */}
        {step === 'review' && (
          <div>
            <div className="rs-top">
              {preview && (
                <button type="button" className="rs-thumb" onClick={() => setZoom(true)} aria-label="Perbesar foto struk">
                  <img src={preview} alt="" />
                </button>
              )}
              <div className="rs-top-fields">
                <div className="has-ico">
                  <input className="form-input" value={merchant} onChange={e => setMerchant(e.target.value)} placeholder="Nama toko" maxLength={60} aria-label="Nama toko" />
                  <Store size={17} className="field-ico" />
                </div>
                <DatePicker value={date} onChange={setDate} title="Tanggal struk" required max={todayStr()} />
              </div>
            </div>

            <div className="rs-section">
              <span>Dibagi ke kategori</span>
              <span className="rs-count">{rows.length}</span>
            </div>

            {barData.length > 0 && (
              <div className="rs-bar" aria-hidden="true">
                {barData.map(b => <span key={b.key} style={{ flex: b.amount, background: b.color }} title={b.name} />)}
              </div>
            )}

            <div className="rs-rows">
              {rows.map(r => (
                <div key={r.key} className="rs-row">
                  <Select
                    className="rs-row-sel"
                    value={r.categoryId}
                    onChange={v => updateRow(r.key, { categoryId: v })}
                    options={catOptions}
                    leftIcon={Tag}
                    placeholder="Pilih kategori"
                    title="Pilih Kategori"
                  />
                  <div className="has-ico rs-row-amt">
                    <input
                      className="form-input"
                      type="text" inputMode="numeric" placeholder="0"
                      value={fmt(r.amount)}
                      onChange={e => updateRow(r.key, { amount: e.target.value.replace(/\D/g, '') })}
                      aria-label="Jumlah"
                    />
                    <Wallet size={17} className="field-ico" />
                  </div>
                  <button type="button" className="btn btn-icon btn-danger rs-row-del" onClick={() => removeRow(r.key)} aria-label="Hapus baris">
                    <Trash2 size={14} />
                  </button>
                  {r.items && <div className="rs-row-items">{r.items}</div>}
                </div>
              ))}
              {rows.length === 0 && <div className="rs-empty">Belum ada baris. Tambahkan kategori di bawah.</div>}
            </div>

            <button type="button" className="rs-add" onClick={addRow}><Plus size={14} /> Tambah kategori</button>

            <div className={`rs-sum${diff === 0 ? ' is-ok' : ' is-off'}`}>
              <div className="rs-sum-line"><span>Total struk</span><strong>{formatRupiah(strukTotal)}</strong></div>
              <div className="rs-sum-line"><span>Dibagi ke kategori</span><strong>{formatRupiah(sum)}</strong></div>
              <div className="rs-sum-status">
                {diff === 0 ? (
                  <><CheckCircle size={14} /> Sesuai total struk</>
                ) : (
                  <>
                    <AlertTriangle size={14} />
                    <span>Selisih {diff > 0 ? '+' : '-'}{formatRupiah(Math.abs(diff))} dari total struk</span>
                    <button type="button" className="rs-link" onClick={matchTotal}>Sesuaikan</button>
                  </>
                )}
              </div>
              {adjusted && diff === 0 && (
                <div className="rs-sum-hint">Jumlah item disesuaikan dengan total akhir (pajak, diskon, atau biaya layanan).</div>
              )}
            </div>

            <label className="rs-check">
              <input type="checkbox" checked={includeItems} onChange={e => setIncludeItems(e.target.checked)} />
              <span>Tulis nama item di catatan transaksi</span>
            </label>

            <div className="rs-actions">
              <button type="button" className="btn btn-ghost" onClick={retake} disabled={saving}><RotateCcw size={14} /> Foto ulang</button>
              <button type="button" className="btn btn-primary" onClick={handleSave} disabled={!valid || saving}>
                {saving ? 'Menyimpan...' : `Simpan ${new Set(rows.map(r => r.categoryId)).size} transaksi`}
              </button>
            </div>
          </div>
        )}
      </div>

      {zoom && preview && createPortal(
        <div className="rs-zoom" onClick={() => setZoom(false)} role="dialog" aria-label="Foto struk">
          <img src={preview} alt="Foto struk" />
          <button type="button" className="btn btn-icon btn-ghost rs-zoom-x" aria-label="Tutup"><X size={16} /></button>
        </div>,
        document.body
      )}
    </>
  )
}