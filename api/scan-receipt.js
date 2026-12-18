// Vercel Serverless Function — POST /api/scan-receipt
// AI hanya MEMBACA baris struk (nama, harga, diskon, kategori).
// Penjumlahan per kategori dan pencocokan total dilakukan di kode, bukan oleh AI.
//
// Environment variable (Vercel → Settings → Environment Variables):
//   GEMINI_API_KEY   (wajib)  kunci dari https://aistudio.google.com/apikey
//   GEMINI_MODEL     (opsional) paksa model tertentu, dicoba paling dulu

export const config = { maxDuration: 60 }

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY
const PREFERRED = [...new Set([process.env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'].filter(Boolean))]
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp']
const MAX_BASE64 = 4_000_000
const TIMEOUT_MS = 55000

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_receipt: { type: 'BOOLEAN' },
    merchant: { type: 'STRING' },
    date: { type: 'STRING', nullable: true },
    item_count: { type: 'INTEGER', nullable: true },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          category_id: { type: 'STRING' },
          price: { type: 'NUMBER' },
          discount: { type: 'NUMBER' },
        },
        required: ['name', 'category_id', 'price', 'discount'],
      },
    },
    total: { type: 'NUMBER' },
  },
  required: ['is_receipt', 'merchant', 'total', 'items'],
}

function buildPrompt(categories) {
  const list = categories.map(c => `- id: ${c.id} | nama: ${c.name}`).join('\n')
  return `Kamu asisten pencatat keuangan rumah tangga di Indonesia. Gambar adalah foto struk/nota belanja.

Tugas:
1. is_receipt: apakah gambar benar-benar struk/nota pembelian.
2. merchant (nama toko), date (YYYY-MM-DD, null bila tidak terbaca; "06-12-26" berarti 2026-12-06), total (TOTAL AKHIR yang dibayar, lihat baris "Sub Total"/"Total"/"Pembayaran", bilangan bulat rupiah), item_count (angka pada baris "Total Item" bila tercetak, selain itu null).
3. Tulis SETIAP baris barang di struk sebagai satu entri pada items, berurutan seperti di struk. JANGAN digabung, JANGAN dilewati, termasuk barang yang namanya atau harganya sama.
   - name: nama barang yang mudah dibaca, singkatan diperluas (mis. "BIORE B/F P/MILD8" -> "Biore Body Foam", "365 KANTONG SMPH2" -> "Kantong Sampah"), maks 40 karakter.
   - price: angka di kolom TOTAL (paling kanan) pada baris barang itu, BUKAN kolom HARGA satuan. Untuk barang timbangan (kolom QTY berisi berat seperti 598 atau 842), tetap pakai kolom TOTAL.
   - discount: potongan khusus untuk barang itu, yaitu baris tepat di bawahnya yang bertuliskan HEMAT/DISKON/POTONGAN/PROMO dengan nilai minus. Tulis sebagai angka positif. 0 bila tidak ada.
   - category_id: id dari daftar kategori di bawah.

Aturan:
- Baris ringkasan di bagian bawah (Hemat Produk, Hemat Member, Total Hemat, Total Item, BTKP, BKP, DPP, PPN, tunai, kembalian, pembayaran) BUKAN barang. Diskon pada ringkasan itu sudah tercatat di baris HEMAT per barang, jadi JANGAN dikurangkan lagi.
- Pemisah ribuan bisa titik atau koma ("42,990" = 42990, "12.500" = 12500). Keluarkan bilangan bulat tanpa pemisah.
- Pemeriksaan wajib sebelum menjawab: jumlah semua (price - discount) harus sama dengan total. Jika tidak sama, baca ulang baris yang meragukan.
- category_id HARUS salah satu id dari daftar. Jangan membuat id baru.
- Panduan kategori: sayur, buah, daging, ikan, ayam, bumbu, minyak, makanan, minuman, camilan -> kategori makan/minum; obat, vitamin -> kesehatan; sabun mandi, shampoo, pasta gigi, tisu, kantong sampah, pembersih, deterjen, perlengkapan rumah, pakaian -> kategori belanja; pulsa/listrik/internet -> tagihan. Bila tidak ada yang cocok, pakai "Lainnya" jika tersedia.

Daftar kategori:
${list}`
}

async function verifyUser(token) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return false
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_KEY },
    })
    return r.ok
  } catch { return false }
}

const modelVersion = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0)

async function discoverModels(apiKey, signal) {
  try {
    const r = await fetch(`${GEMINI_BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey }, signal })
    if (!r.ok) return []
    const { models = [] } = await r.json()
    return models
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name).replace(/^models\//, ''))
      .filter(n => /^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(n))
      .sort((a, b) => (b.includes('lite') - a.includes('lite')) || modelVersion(b) - modelVersion(a))
      .slice(0, 4)
  } catch { return [] }
}

async function callGemini(model, apiKey, body, signal) {
  return fetch(`${GEMINI_BASE}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  })
}

// Bersihkan hasil AI dan hitung jumlahnya di sini (bukan oleh AI)
function readItems(parsed, validIds) {
  const items = []
  for (const it of Array.isArray(parsed?.items) ? parsed.items : []) {
    if (!it) continue
    const price = Math.round(Number(it.price))
    if (!Number.isFinite(price) || price <= 0) continue
    let discount = Math.abs(Math.round(Number(it.discount) || 0))
    if (!Number.isFinite(discount) || discount >= price) discount = 0
    items.push({
      name: String(it.name || '').trim().slice(0, 50) || 'Item',
      category_id: validIds.has(it.category_id) ? it.category_id : '', // kosong = user yang memilih
      price,
      discount,
      amount: price - discount,
    })
  }
  return { items, sum: items.reduce((s, i) => s + i.amount, 0) }
}

const readTotal = p => {
  const t = Math.round(Number(p?.total))
  return Number.isFinite(t) && t > 0 ? t : 0
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'Method tidak diizinkan' })
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return res.status(500).json({ error: 'GEMINI_API_KEY belum diatur di Vercel.' })

  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!token || !(await verifyUser(token))) {
    return res.status(401).json({ error: 'Sesi login tidak valid. Silakan login ulang.' })
  }

  const { image, mime, categories } = req.body || {}
  if (typeof image !== 'string' || !image || image.length > MAX_BASE64) {
    return res.status(400).json({ error: 'Gambar tidak valid atau terlalu besar.' })
  }
  if (!ALLOWED_MIME.includes(mime)) return res.status(400).json({ error: 'Format gambar harus JPG, PNG, atau WebP.' })
  if (!Array.isArray(categories) || categories.length === 0 || categories.length > 60) {
    return res.status(400).json({ error: 'Daftar kategori tidak valid.' })
  }
  const cats = categories
    .filter(c => c && typeof c.id === 'string' && typeof c.name === 'string')
    .map(c => ({ id: c.id, name: c.name.slice(0, 40) }))
  const validIds = new Set(cats.map(c => c.id))

  const firstContents = [{
    role: 'user',
    parts: [{ text: buildPrompt(cats) }, { inline_data: { mime_type: mime, data: image } }],
  }]
  const genCfg = { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  const failed = new Set()
  const st = { status: 0, msg: '', keyRejected: false }

  async function ask(contents, models) {
    for (const model of models) {
      if (failed.has(model)) continue
      let r
      try { r = await callGemini(model, apiKey, { contents, generationConfig: genCfg }, ctrl.signal) }
      catch (e) {
        if (e.name === 'AbortError') return null
        st.status = 503; st.msg = String(e.message); failed.add(model); continue
      }
      st.status = r.status
      if (!r.ok) {
        st.msg = (await r.text().catch(() => '')).slice(0, 400)
        console.error('[scan-receipt]', model, r.status, st.msg)
        if (r.status === 401 || r.status === 403 || /API key not valid|API_KEY_INVALID/i.test(st.msg)) { st.keyRejected = true; return null }
        failed.add(model)
        continue
      }
      const data = await r.json().catch(() => null)
      const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || ''
      try { return { parsed: JSON.parse(text), model } }
      catch {
        st.status = 502
        st.msg = data?.promptFeedback?.blockReason ? `Diblokir: ${data.promptFeedback.blockReason}` : 'Respons AI bukan JSON'
        console.error('[scan-receipt]', model, st.msg)
        failed.add(model)
      }
    }
    return null
  }

  let result = null
  let read = { items: [], sum: 0 }
  let total = 0

  try {
    result = await ask(firstContents, PREFERRED)
    if (!result && !st.keyRejected && !ctrl.signal.aborted && st.status !== 429) {
      result = await ask(firstContents, await discoverModels(apiKey, ctrl.signal))
    }

    if (result?.parsed?.is_receipt) {
      read = readItems(result.parsed, validIds)
      total = readTotal(result.parsed)

      // Jumlah item tidak cocok dengan total struk -> minta AI memeriksa ulang (1x)
      if (read.items.length && total && read.sum !== total && !ctrl.signal.aborted) {
        const diff = total - read.sum
        const retryContents = [
          ...firstContents,
          { role: 'model', parts: [{ text: JSON.stringify(result.parsed) }] },
          {
            role: 'user',
            parts: [{
              text: `Penjumlahan (price - discount) semua item = ${read.sum}, sedangkan total struk = ${total} (selisih ${diff > 0 ? '+' : ''}${diff}). Periksa ulang gambar dan perbaiki: barang yang terlewat, harga yang salah baca (pakai kolom TOTAL, bukan HARGA satuan), diskon HEMAT yang belum dikurangkan atau terhitung dua kali, dan nilai total itu sendiri. Kembalikan JSON lengkap yang sudah diperbaiki.`,
            }],
          },
        ]
        const r2 = await ask(retryContents, [result.model])
        if (r2?.parsed?.is_receipt) {
          const read2 = readItems(r2.parsed, validIds)
          const total2 = readTotal(r2.parsed) || total
          if (read2.items.length && Math.abs(total2 - read2.sum) < Math.abs(total - read.sum)) {
            result = r2; read = read2; total = total2
          }
        }
      }
    }
  } finally { clearTimeout(timer) }

  if (!result) {
    if (st.keyRejected) return res.status(500).json({ error: 'API key Gemini ditolak. Periksa nilai GEMINI_API_KEY di Vercel lalu Redeploy.', detail: `${st.status}: ${st.msg}` })
    if (st.status === 429) return res.status(429).json({ error: 'Kuota AI gratis sedang penuh. Coba lagi sebentar, atau besok.', detail: st.msg })
    if (ctrl.signal.aborted) return res.status(504).json({ error: 'Pemindaian terlalu lama. Coba lagi dengan foto yang lebih jelas.' })
    return res.status(502).json({
      error: 'AI belum bisa membaca struk ini. Coba foto ulang atau input manual.',
      detail: `${st.status}: ${st.msg}`,
    })
  }

  if (!result.parsed.is_receipt) {
    return res.status(422).json({ error: 'Gambar tidak terlihat seperti struk belanja. Coba foto yang lebih jelas.' })
  }
  if (read.items.length === 0) {
    return res.status(422).json({ error: 'Tidak ada item yang bisa dibaca. Coba foto ulang atau input manual.' })
  }

  const date = typeof result.parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(result.parsed.date) ? result.parsed.date : null
  const ic = Number(result.parsed.item_count)

  return res.status(200).json({
    merchant: String(result.parsed.merchant || '').trim().slice(0, 60),
    date,
    total: total || read.sum,
    itemCount: Number.isInteger(ic) && ic > 0 ? ic : null,
    items: read.items, // { name, category_id, price, discount, amount }
    model: result.model,
  })
}