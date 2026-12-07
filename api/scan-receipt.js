// Vercel Serverless Function — POST /api/scan-receipt
// Membaca foto struk dengan Gemini, lalu mengembalikan total per kategori.
//
// Environment variable (Vercel → Settings → Environment Variables):
//   GEMINI_API_KEY   (wajib)  kunci dari https://aistudio.google.com/apikey
//   GEMINI_MODEL     (opsional) paksa model tertentu, dicoba paling dulu
// VITE_SUPABASE_URL & VITE_SUPABASE_ANON_KEY sudah ada, dipakai ulang untuk cek login.

export const config = { maxDuration: 30 }

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY
// Model lama (2.5) sudah dipensiunkan Google. Jika semua gagal 404, server mencari model Flash yang tersedia sendiri.
const PREFERRED = [...new Set([process.env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'].filter(Boolean))]
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp']
const MAX_BASE64 = 4_000_000

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_receipt: { type: 'BOOLEAN' },
    merchant: { type: 'STRING' },
    date: { type: 'STRING', nullable: true },
    total: { type: 'NUMBER' },
    allocations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          category_id: { type: 'STRING' },
          subtotal: { type: 'NUMBER' },
          items: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['category_id', 'subtotal', 'items'],
      },
    },
  },
  required: ['is_receipt', 'merchant', 'total', 'allocations'],
}

function buildPrompt(categories) {
  const list = categories.map(c => `- id: ${c.id} | nama: ${c.name}`).join('\n')
  return `Kamu asisten pencatat keuangan rumah tangga di Indonesia. Gambar adalah foto struk/nota belanja.

Tugas:
1. Tentukan apakah gambar benar-benar struk/nota/bon pembelian (is_receipt).
2. Baca nama toko (merchant), tanggal transaksi (date, format YYYY-MM-DD, null bila tidak terbaca), dan TOTAL AKHIR yang dibayar (total, rupiah bulat, setelah pajak/diskon/biaya layanan).
3. Kelompokkan SEMUA item ke kategori dari daftar di bawah. Untuk setiap kategori yang dipakai, jumlahkan harga item-itemnya (subtotal, rupiah bulat) dan tuliskan maksimal 6 nama item utama (items, singkat, bahasa Indonesia).

Aturan:
- category_id HARUS salah satu id dari daftar. Jangan membuat id baru.
- Pilih kategori yang paling cocok dengan namanya. Umumnya: makanan, minuman, bahan makanan, camilan -> kategori makan/minum; obat, vitamin, alat kesehatan -> kategori kesehatan; sabun, detergen, perlengkapan rumah, peralatan, pakaian -> kategori belanja; pulsa/listrik/internet -> tagihan. Bila tidak ada yang cocok, pakai kategori "Lainnya" jika tersedia.
- Angka di struk Indonesia memakai titik sebagai pemisah ribuan ("12.500" = 12500) dan koma untuk desimal. Keluarkan angka murni tanpa pemisah.
- Diskon pada item dikurangkan dari subtotal kategorinya. Jangan menghitung baris subtotal/total/tunai/kembalian sebagai item.
- Jangan buat satu entri per item; gabungkan menjadi satu entri per kategori.

Daftar kategori:
${list}`
}

// Skala nilai agar jumlahnya persis = target (metode sisa terbesar)
function scaleTo(values, target) {
  const sum = values.reduce((a, b) => a + b, 0)
  if (sum === target || sum <= 0) return values
  const raw = values.map(v => (v * target) / sum)
  const out = raw.map(Math.floor)
  let rem = target - out.reduce((a, b) => a + b, 0)
  const order = raw.map((r, i) => [r - out[i], i]).sort((a, b) => b[0] - a[0])
  for (let k = 0; rem > 0 && order.length; k++, rem--) out[order[k % order.length][1]]++
  return out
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

  const body = {
    contents: [{ parts: [{ text: buildPrompt(cats) }, { inline_data: { mime_type: mime, data: image } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 25000)
  const tried = new Set()
  let parsed = null
  let usedModel = null
  let lastStatus = 0
  let lastMsg = ''
  let keyRejected = false

  async function attempt(models) {
    for (const model of models) {
      if (tried.has(model)) continue
      tried.add(model)
      let r
      try { r = await callGemini(model, apiKey, body, ctrl.signal) }
      catch (e) {
        if (e.name === 'AbortError') return
        lastStatus = 503; lastMsg = String(e.message); continue
      }
      lastStatus = r.status
      if (!r.ok) {
        lastMsg = (await r.text().catch(() => '')).slice(0, 400)
        console.error('[scan-receipt]', model, r.status, lastMsg)
        if (r.status === 401 || r.status === 403 || /API key not valid|API_KEY_INVALID/i.test(lastMsg)) { keyRejected = true; return }
        continue // 404 (model pensiun), 429, 5xx, atau 400 khusus model: coba model berikutnya
      }
      const data = await r.json().catch(() => null)
      const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || ''
      try { parsed = JSON.parse(text); usedModel = model; return }
      catch {
        lastStatus = 502
        lastMsg = data?.promptFeedback?.blockReason ? `Diblokir: ${data.promptFeedback.blockReason}` : 'Respons AI bukan JSON'
        console.error('[scan-receipt]', model, lastMsg)
      }
    }
  }

  try {
    await attempt(PREFERRED)
    if (!parsed && !keyRejected && !ctrl.signal.aborted && lastStatus !== 429) {
      await attempt(await discoverModels(apiKey, ctrl.signal))
    }
  } finally { clearTimeout(timer) }

  if (!parsed) {
    if (keyRejected) return res.status(500).json({ error: 'API key Gemini ditolak. Periksa nilai GEMINI_API_KEY di Vercel lalu Redeploy.', detail: `${lastStatus}: ${lastMsg}` })
    if (lastStatus === 429) return res.status(429).json({ error: 'Kuota AI gratis sedang penuh. Coba lagi sebentar, atau besok.', detail: lastMsg })
    if (ctrl.signal.aborted) return res.status(504).json({ error: 'Pemindaian terlalu lama. Coba lagi dengan foto yang lebih jelas.' })
    return res.status(502).json({
      error: 'AI belum bisa membaca struk ini. Coba foto ulang atau input manual.',
      detail: `${lastStatus}: ${lastMsg}`,
    })
  }

  if (!parsed.is_receipt) {
    return res.status(422).json({ error: 'Gambar tidak terlihat seperti struk belanja. Coba foto yang lebih jelas.' })
  }

  // Gabung duplikat & buang yang tidak valid
  const merged = new Map()
  for (const a of parsed.allocations || []) {
    if (!validIds.has(a.category_id)) continue
    const sub = Math.round(Number(a.subtotal))
    if (!Number.isFinite(sub) || sub <= 0) continue
    const cur = merged.get(a.category_id) || { subtotal: 0, items: [] }
    cur.subtotal += sub
    cur.items.push(...(Array.isArray(a.items) ? a.items : []))
    merged.set(a.category_id, cur)
  }
  if (merged.size === 0) {
    return res.status(422).json({ error: 'Tidak ada item yang bisa dikelompokkan. Coba foto ulang atau input manual.' })
  }

  const entries = [...merged.entries()]
  const subs = entries.map(([, v]) => v.subtotal)
  const sumSub = subs.reduce((a, b) => a + b, 0)
  const total = Math.round(Number(parsed.total))
  const target = Number.isFinite(total) && total > 0 ? total : sumSub
  const amounts = scaleTo(subs, target)

  const allocations = entries
    .map(([category_id, v], i) => ({
      category_id,
      amount: amounts[i],
      items: [...new Set(v.items.map(s => String(s).trim().slice(0, 40)).filter(Boolean))].slice(0, 6).join(', '),
    }))
    .filter(a => a.amount > 0)

  const date = typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : null

  return res.status(200).json({
    merchant: String(parsed.merchant || '').trim().slice(0, 60),
    date,
    total: target,
    adjusted: sumSub !== target,
    allocations,
    model: usedModel,
  })
}