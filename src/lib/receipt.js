import { supabase } from './supabase'

const MAX_SIDE = 2000 // struk panjang perlu resolusi lebih tinggi agar teks kecil tetap terbaca
const MAX_BLOB = 2_500_000 // ~3,3 MB setelah base64, aman di bawah batas 4,5 MB Vercel

function loadViaImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Format gambar tidak didukung. Coba foto ulang atau pilih JPG/PNG.'))
    }
    img.src = url
  })
}

function loadSource(file) {
  if ('createImageBitmap' in window) {
    return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => loadViaImg(file))
  }
  return loadViaImg(file)
}

const toBlob = (canvas, q) => new Promise(r => canvas.toBlob(r, 'image/jpeg', q))
const toBase64 = blob => new Promise((resolve, reject) => {
  const fr = new FileReader()
  fr.onload = () => resolve(String(fr.result).split(',')[1])
  fr.onerror = () => reject(new Error('Gagal membaca gambar'))
  fr.readAsDataURL(blob)
})

/** Kecilkan & ubah ke JPEG supaya upload cepat dan hemat kuota. */
export async function prepareImage(file) {
  const src = await loadSource(file)
  const w0 = src.naturalWidth || src.width
  const h0 = src.naturalHeight || src.height
  let scale = Math.min(1, MAX_SIDE / Math.max(w0, h0))
  let quality = 0.82
  let blob = null

  for (let i = 0; i < 4; i++) {
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(w0 * scale))
    canvas.height = Math.max(1, Math.round(h0 * scale))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(src, 0, 0, canvas.width, canvas.height)
    blob = await toBlob(canvas, quality)
    if (blob && blob.size <= MAX_BLOB) break
    scale *= 0.8
    quality = 0.74
  }
  src.close?.()
  if (!blob) throw new Error('Gagal memproses gambar')

  return { base64: await toBase64(blob), mime: 'image/jpeg', previewUrl: URL.createObjectURL(blob) }
}

/** Kirim ke /api/scan-receipt dan kembalikan { merchant, date, total, adjusted, allocations[] } */
export async function scanReceipt({ base64, mime }, categories, signal) {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('Sesi login berakhir. Silakan login ulang.')

  let res
  try {
    res = await fetch('/api/scan-receipt', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({
        image: base64,
        mime,
        categories: categories.map(c => ({ id: c.id, name: c.name })),
      }),
    })
  } catch (e) {
    if (e.name === 'AbortError') throw e
    throw new Error('Tidak bisa terhubung ke server. Periksa koneksi internet.')
  }

  let json = null
  try { json = await res.json() } catch { /* bukan JSON */ }

  if (res.status === 404 && !json) {
    throw new Error('Fitur scan hanya jalan di versi yang sudah di-deploy ke Vercel (atau lewat "vercel dev").')
  }
  if (res.status === 413) throw new Error('Foto terlalu besar. Coba foto ulang dengan resolusi lebih kecil.')
  if (json?.detail) console.error('[scan-receipt]', json.detail)
  if (!res.ok) throw new Error(json?.error || `Gagal memindai struk (${res.status})`)
  return json
}