import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  X, Camera, ImagePlus, ScanLine, Sparkles, Store, Trash2, Plus,
  AlertTriangle, CheckCircle, RotateCcw, ShieldCheck,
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
  'Memeriksa total…',
]

const fmt = v => (v ? parseInt(String(v).replace(/\D/g, '') || '0', 10).toLocaleString('id-ID') : '')
const netOf = i => Math.max((Number(i.price) || 0) - (Number(i.discount) || 0), 0)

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
  const [itemCount, setItemCount] = useState(null)
  const [items, setItems] = useState([]) // { key, name, price, discount, categoryId }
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
    const t = setInterval(() => setStatusIdx(i => Math.min(i + 1, STATUS.length - 1)), 2600)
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

  /* ── Kelompokkan item per kategori (dihitung di sini, bukan oleh AI) ── */
  const groups = useMemo(() => {
    const map = new Map()
    items.forEach(it => {
      const id = it.categoryId || ''
      if (!map.has(id)) map.set(id, [])
      map.get(id).push(it)
    })
    const order = id => (id === '' ? -1 : categories.findIndex(c => c.id === id))
    return [...map.entries()]
      .sort((a, b) => order(a[0]) - order(b[0]))
      .map(([id, list]) => ({
        id,
        cat: catMap[id] || null,
        items: list,
        gross: list.reduce((s, i) => s + (Number(i.price) || 0), 0),
        discount: list.reduce((s, i) => s + (Number(i.discount) || 0), 0),
        total: list.reduce((s, i) => s + netOf(i), 0),
      }))
  }, [items, categories, catMap])

  const sum = items.reduce((s, i) => s + netOf(i), 0)
  const diff = strukTotal - sum
  const valid = items.length > 0 && items.every(i => i.categoryId && netOf(i) > 0)
  const barData = groups.filter(g => g.id && g.total > 0)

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
      setItemCount(r.itemCount || null)
      setItems((r.items || []).map(i => ({
        key: ++keyRef.current,
        name: i.name || '',
        price: Number(i.price) || 0,
        discount: Number(i.discount) || 0,
        categoryId: i.category_id || '',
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
    setItems([]); setError(''); setStep('pick')
  }

  const updateItem = (key, patch) => setItems(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r)))
  const removeItem = key => setItems(rs => rs.filter(r => r.key !== key))
  const addItem = (init = {}) => setItems(rs => [...rs, { key: ++keyRef.current, name: '', price: 0, discount: 0, categoryId: '', ...init }])

  // Mengubah harga bersih: diskon tetap, harga asli menyesuaikan
  const setNet = (it, raw) => {
    const net = parseInt(String(raw).replace(/\D/g, '') || '0', 10)
    updateItem(it.key, { price: net + (Number(it.discount) || 0) })
  }

  function addDiffAsItem() {
    if (diff <= 0) return
    const other = categories.find(c => c.name.trim().toLowerCase() === 'lainnya')
    addItem({ name: 'Selisih (belum terbaca)', price: diff, categoryId: other?.id || '' })
  }

  async function handleSave() {
    if (!valid || saving) return
    setSaving(true)

    const byCat = new Map()
    items.forEach(i => {
      const amt = netOf(i)
      const cur = byCat.get(i.categoryId) || { amount: 0, list: [] }
      cur.amount += amt
      cur.list.push(`${i.name.trim() || 'Item'} ${fmt(amt)}`)
      byCat.set(i.categoryId, cur)
    })

    const base = merchant.trim() ? `${merchant.trim()} (struk)` : 'Struk belanja'
    const payload = [...byCat].map(([category_id, v]) => ({
      user_id: user.id,
      type: 'expense',
      category_id,
      amount: v.amount,
      date,
      note: (includeItems ? `${base}: ${v.list.join(', ')}` : base).slice(0, 1500),
    }))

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

  return (
    <>
      <div className="rs-view" role="group" aria-label="Scan struk belanja">
        <div className="rs-head">
          <div className="rs-head-txt">
            <h2 className="modal-title" style={{ margin: 0 }}>Scan Struk</h2>
            <div className="rs-sub">
              {step === 'pick' && 'Foto struk, kategori terisi otomatis'}
              {step === 'scanning' && 'Sedang memproses…'}
              {step === 'review' && 'Periksa setiap item sebelum disimpan'}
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
              <span>Foto hanya dikirim untuk dibaca AI dan tidak disimpan. Yang tersimpan hanya total per kategori beserta daftar itemnya.</span>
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
              <span>Rincian per kategori</span>
              <span className="rs-count">{items.length} item</span>
            </div>

            {barData.length > 0 && (
              <div className="rs-bar" aria-hidden="true">
                {barData.map(g => <span key={g.id} style={{ flex: g.total, background: g.cat?.color || '#6b7280' }} title={g.cat?.name} />)}
              </div>
            )}

            <div className="rs-groups">
              {groups.map(g => (
                <div key={g.id || 'none'} className={`rs-group${g.id ? '' : ' is-none'}`}>
                  <div className="rs-group-head">
                    <span className="rs-group-ico" style={{ background: `${g.cat?.color || '#6b7280'}20` }}>
                      <CategoryIcon icon={g.cat?.icon || 'Package'} size={16} color={g.cat?.color || 'var(--text-muted)'} />
                    </span>
                    <span className="rs-group-name">{g.cat?.name || 'Belum dipilih kategorinya'}</span>
                    <span className="rs-group-count">{g.items.length} item</span>
                    <strong className="rs-group-total">{formatRupiah(g.total)}</strong>
                  </div>
                  {g.discount > 0 && (
                    <div className="rs-group-sub">
                      Sebelum diskon {formatRupiah(g.gross)} · Diskon <b>-{formatRupiah(g.discount)}</b>
                    </div>
                  )}
                  <div className="rs-items">
                    {g.items.map((it, idx) => (
                      <div key={it.key} className="rs-item">
                        <div className="rs-item-main">
                          <input
                            className="rs-item-name"
                            value={it.name}
                            onChange={e => updateItem(it.key, { name: e.target.value })}
                            placeholder="Nama item"
                            maxLength={50}
                            aria-label={`Nama item ${idx + 1}`}
                          />
                          {it.discount > 0 && (
                            <div className="rs-item-calc">
                              {formatRupiah(it.price)} <b>- diskon {formatRupiah(it.discount)}</b>
                            </div>
                          )}
                        </div>
                        <input
                          className="rs-item-amt"
                          type="text" inputMode="numeric" placeholder="0"
                          value={fmt(netOf(it))}
                          onChange={e => setNet(it, e.target.value)}
                          aria-label="Harga bersih"
                        />
                        <Select
                          size="sm"
                          className="rs-item-sel"
                          value={it.categoryId}
                          onChange={v => updateItem(it.key, { categoryId: v })}
                          options={catOptions}
                          placeholder="Pilih kategori"
                          title="Pindah ke kategori"
                        />
                        <button type="button" className="rs-item-del" onClick={() => removeItem(it.key)} aria-label="Hapus item">
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {items.length === 0 && <div className="rs-empty">Belum ada item. Tambahkan di bawah.</div>}
            </div>

            <button type="button" className="rs-add" onClick={() => addItem()}><Plus size={14} /> Tambah item</button>

            <div className={`rs-sum${diff === 0 ? ' is-ok' : ' is-off'}`}>
              <div className="rs-sum-line"><span>Total struk</span><strong>{formatRupiah(strukTotal)}</strong></div>
              <div className="rs-sum-line"><span>Jumlah semua item</span><strong>{formatRupiah(sum)}</strong></div>
              {itemCount && (
                <div className="rs-sum-line">
                  <span>Item di struk / terbaca</span>
                  <strong>{itemCount} / {items.length}</strong>
                </div>
              )}
              <div className="rs-sum-status">
                {diff === 0 ? (
                  <><CheckCircle size={14} /> Jumlah item sesuai total struk</>
                ) : (
                  <>
                    <AlertTriangle size={14} />
                    <span>
                      {diff > 0
                        ? `Masih kurang ${formatRupiah(diff)} dari total struk. Mungkin ada item terlewat.`
                        : `Lebih ${formatRupiah(Math.abs(diff))} dari total struk. Periksa harga atau diskon.`}
                    </span>
                    {diff > 0 && <button type="button" className="rs-link" onClick={addDiffAsItem}>Tambah selisih</button>}
                  </>
                )}
              </div>
              {itemCount && itemCount !== items.length && (
                <div className="rs-sum-hint">Struk mencatat {itemCount} item, terbaca {items.length} baris. Angka bisa berbeda jika ada barang dengan qty lebih dari 1.</div>
              )}
            </div>

            <label className="rs-check">
              <input type="checkbox" checked={includeItems} onChange={e => setIncludeItems(e.target.checked)} />
              <span>Tulis rincian item (nama + harga) di catatan transaksi</span>
            </label>

            <div className="rs-actions">
              <button type="button" className="btn btn-ghost" onClick={retake} disabled={saving}><RotateCcw size={14} /> Foto ulang</button>
              <button type="button" className="btn btn-primary" onClick={handleSave} disabled={!valid || saving}>
                {saving ? 'Menyimpan...' : `Simpan ${groups.length} transaksi`}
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