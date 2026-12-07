import { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { X, ArrowDownLeft, ArrowUpRight, Wallet, Tag, FileText } from 'lucide-react'
import Select from './Select'
import { CategoryIcon } from './CategoryIcon'
import DatePicker from './DatePicker'
import ReceiptScanner, { ScanEntryButton } from './ReceiptScanner'
import { todayStr } from '../lib/utils'

export default function TransactionModal({ onClose, onSaved, editData }) {
  const { user } = useAuth()
  const toast = useToast()
  const [type, setType] = useState(editData?.type || 'expense')
  const [amount, setAmount] = useState(editData?.amount || '')
  const [categoryId, setCategoryId] = useState(editData?.category_id || '')
  const [note, setNote] = useState(editData?.note || '')
  const [date, setDate] = useState(editData?.date || todayStr())
  const [categories, setCategories] = useState([])
  const [loading, setLoading] = useState(false)
  const [showScanner, setShowScanner] = useState(false)
  const [switched, setSwitched] = useState(false) // animasi isi hanya setelah berpindah tampilan, bukan saat modal pertama dibuka
  const modalRef = useRef(null)

  function toggleScanner(on) {
    setSwitched(true)
    setShowScanner(on)
    if (modalRef.current) modalRef.current.scrollTop = 0
  }

  useEffect(() => {
    loadCategories()
  }, [type])

  async function loadCategories() {
    const { data } = await supabase
      .from('categories')
      .select('*')
      .in('type', [type, 'both'])
      .order('name')
    setCategories(data || [])
    if (data?.length && !categoryId) setCategoryId(data[0].id)
  }

  async function handleSave(e) {
    e.preventDefault()
    if (!amount || !categoryId) return
    setLoading(true)

    const payload = {
      user_id: user.id,
      type,
      amount: parseFloat(amount),
      category_id: categoryId,
      note: note.trim() || null,
      date,
    }

    let error
    if (editData) {
      ;({ error } = await supabase.from('transactions').update(payload).eq('id', editData.id))
    } else {
      ;({ error } = await supabase.from('transactions').insert(payload))
    }

    setLoading(false)
    if (!error) {
      toast.success(editData ? 'Transaksi diperbarui' : 'Transaksi berhasil disimpan')
      onSaved()
      onClose()
    } else {
      toast.error('Gagal menyimpan: ' + error.message)
    }
  }

  function handleAmountInput(e) {
    const val = e.target.value.replace(/[^0-9]/g, '')
    setAmount(val)
  }

  const displayAmount = amount ? parseInt(amount).toLocaleString('id-ID') : ''

  return (
    <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && !showScanner && onClose()}>
      <div className="modal" ref={modalRef}>
        {showScanner ? (
          <ReceiptScanner
            onBack={() => toggleScanner(false)}
            onSaved={() => { onSaved(); onClose() }}
          />
        ) : (
        <div className={switched ? 'rs-view' : undefined}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <h2 className="modal-title" style={{ margin: 0 }}>{editData ? 'Edit Transaksi' : 'Tambah Transaksi'}</h2>
          <button className="btn btn-icon btn-ghost" onClick={onClose}><X size={16} /></button>
        </div>

        {!editData && <ScanEntryButton onClick={() => toggleScanner(true)} />}

        <form onSubmit={handleSave}>
          <div className="form-group">
            <label className="form-label">Jenis</label>
            <div className="type-toggle">
              <button type="button" className={type === 'expense' ? 'active-expense' : ''} onClick={() => { setType('expense'); setCategoryId('') }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                <ArrowDownLeft size={14} /> Pengeluaran
              </button>
              <button type="button" className={type === 'income' ? 'active-income' : ''} onClick={() => { setType('income'); setCategoryId('') }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                <ArrowUpRight size={14} /> Pemasukan
              </button>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">Jumlah (Rp)</label>
            <div className="has-ico">
              <input
                className="form-input"
                type="text"
                inputMode="numeric"
                placeholder="0"
                value={displayAmount}
                onChange={handleAmountInput}
                required
                style={{ fontSize: 20, fontFamily: 'var(--font-display)' }}
              />
              <Wallet size={17} className="field-ico" />
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">Kategori</label>
            <Select
              value={categoryId}
              onChange={setCategoryId}
              leftIcon={Tag}
              placeholder="Pilih kategori"
              title="Pilih Kategori"
              required
              options={categories.map(c => ({
                value: c.id, label: c.name,
                icon: <CategoryIcon icon={c.icon} size={15} color={c.color} />,
              }))}
            />
          </div>

          <div className="form-group">
            <label className="form-label">Tanggal</label>
            <DatePicker value={date} onChange={setDate} title="Pilih Tanggal" required />
          </div>

          <div className="form-group">
            <label className="form-label">Catatan (opsional)</label>
            <div className="has-ico">
              <input className="form-input" type="text" placeholder="Cth: Makan siang di warung" value={note} onChange={e => setNote(e.target.value)} />
              <FileText size={17} className="field-ico" />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
            <button type="button" className="btn btn-ghost" onClick={onClose} style={{ flex: 1, justifyContent: 'center' }}>Batal</button>
            <button type="submit" className="btn btn-primary" disabled={loading} style={{ flex: 1, justifyContent: 'center' }}>
              {loading ? 'Menyimpan...' : 'Simpan'}
            </button>
          </div>
        </form>
        </div>
        )}
      </div>
    </div>
  )
}