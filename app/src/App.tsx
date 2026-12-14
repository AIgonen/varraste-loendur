import { useCallback, useEffect, useRef, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { loadModel, infer, select, defaultTune, toOriginal, ModelOutputError, type Inference } from './lib/yolo'
import { supabase, activeModel, saveCount, bundleId, installErrorLog, reportError, type Det } from './lib/supabase'
import Login from './Login'
import Review from './Review'
import History from './History'

const APP_VERSION = '0.6.1'
installErrorLog(APP_VERSION)

type Model = { tag: string; file: string; conf: number }

export default function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [checked, setChecked] = useState(false)
  const [demo, setDemo] = useState(false)                       // ilma kontota: loendab ja ekspordib, ei salvesta

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => { setSession(data.session); setChecked(true) })
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s))
    return () => data.subscription.unsubscribe()
  }, [])

  if (!checked) return null
  if (demo) return <Main email="demorežiim (ei salvestata)" demo onExit={() => setDemo(false)} />
  if (!session) return <Login onDemo={() => setDemo(true)} />
  return <Main email={session.user.email ?? ''} demo={false} onExit={() => supabase.auth.signOut()} />
}

function Main({ email, demo, onExit }: { email: string; demo: boolean; onExit: () => void }) {
  const [view, setView] = useState<'count' | 'history'>('count')
  return (
    <div className="wrap">
      <div className="top">
        <h1>Varraste Loendur</h1>
        {!demo && <button className="link" onClick={() => setView(view === 'count' ? 'history' : 'count')}>
          {view === 'count' ? 'Ajalugu' : '← Loendama'}
        </button>}
        <button className="link" onClick={onExit}>{demo ? 'Välju' : 'Logi välja'}</button>
      </div>
      <div className="who">{email}</div>
      {/* Loendaja jääb alles ka ajaloo ajal (peidetult) – mudelit ei pea uuesti laadima */}
      <div hidden={view !== 'count'}><Counter demo={demo} /></div>
      {view === 'history' && <History />}
    </div>
  )
}

function Counter({ demo }: { demo: boolean }) {
  const [status, setStatus] = useState('Vajuta "Laadi mudel"')
  const [model, setModel] = useState<Model | null>(null)
  const [shot, setShot] = useState<Shot | null>(null)          // praegu ülevaatusel olev foto
  const [last, setLast] = useState<number | null>(null)        // viimati kinnitatud arv
  const [code, setCode] = useState('')                          // kimbu kood saatelehelt (valikuline)
  const [mode, setMode] = useState<'auto' | 'wasm'>('auto')
  const [backend, setBackend] = useState<'webgpu' | 'wasm' | null>(null)
  const [busy, setBusy] = useState(false)
  const [diagnostic, setDiagnostic] = useState<Diagnostic | null>(null)
  const [copyStatus, setCopyStatus] = useState('')
  const work = useRef<HTMLCanvasElement>(null)                 // nähtamatu canvas mudeli sisendiks
  const operation = useRef<symbol | null>(null)                // sünkroonne lukk ka enne Reacti uut renderdust
  const bitmap = useRef<ImageBitmap | null>(null)
  const pendingConfirmation = useRef<{ img: ImageBitmap; count: number } | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!operation.current) { bitmap.current?.close(); bitmap.current = null }
    }
  }, [])

  const begin = useCallback(() => {
    if (operation.current) return null
    const token = Symbol(); operation.current = token; setBusy(true)
    return token
  }, [])
  const closePhoto = useCallback(() => {
    bitmap.current?.close(); bitmap.current = null; setShot(null)
  }, [])
  const finishConfirmation = useCallback((count: number) => {
    closePhoto()
    setLast(count); setCode(''); setStatus('Pildista järgmine kimp.')
  }, [closePhoto])
  const finish = useCallback((token: symbol) => {
    if (operation.current !== token) return
    operation.current = null
    if (mounted.current) {
      setBusy(false)
      // A confirmation response can arrive while a debounced contrast run is active.
      // Finish the confirmed photo once its bitmap is no longer being read.
      const confirmation = pendingConfirmation.current
      pendingConfirmation.current = null
      if (confirmation && confirmation.img === bitmap.current) {
        finishConfirmation(confirmation.count)
      }
    }
    else { bitmap.current?.close(); bitmap.current = null }
  }, [finishConfirmation])

  useEffect(() => { document.title = shot ? 'Kinnita · Varraste Loendur' : 'Varraste Loendur' }, [shot])

  async function onLoad() {
    const token = begin(); if (!token) return
    setModel(null); setBackend(null); setLast(null)
    setStatus('Laen mudelit…')
    let m: Model | undefined
    try {
      const active = await activeModel()
      if (!mounted.current) return
      m = { tag: active.tag, file: active.file_name, conf: active.conf_threshold }
      const ep = await loadModel(`${import.meta.env.BASE_URL}${m.file}`, mode)
      if (!mounted.current) return
      setModel(m); setBackend(ep)
      setStatus(`Mudel ${m.tag} laetud (${ep === 'wasm' ? 'WASM / CPU' : 'WebGPU, WASM-varuga'}). Pildista kimbu otsa.`)
    } catch (err) {
      console.error(err)
      if (mounted.current) setStatus(m
        ? `Mudeli faili "${m.file}" ei õnnestunud laadida. ${errorText(err)}`
        : 'Aktiivse varraste mudeli teavet ei õnnestunud laadida. Kontrolli ühendust ja vajuta uuesti „Laadi mudel”.')
    } finally { finish(token) }
  }

  function changeMode(compatibility: boolean) {
    if (operation.current || shot) return
    setMode(compatibility ? 'wasm' : 'auto'); setModel(null); setBackend(null); setLast(null)
    setStatus('Arvutusrežiim muudetud. Vajuta uuesti "Laadi mudel".')
  }

  async function onPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    e.target.value = ''                          // sama faili saab uuesti valida
    if (!f || !model || shot) return
    const token = begin(); if (!token) return
    let img: ImageBitmap | null = null, retained = false
    setStatus('Loendan…'); setLast(null)
    setShot(null); setDiagnostic(null); setCopyStatus('')
    try {
      try { img = await createImageBitmap(f, { imageOrientation: 'from-image' }) }
      catch { throw new Error('Seda faili ei saa pildina avada. Vali JPEG, PNG või WebP foto.') }
      if (!mounted.current) return
      const first = await infer(img, work.current!, 0)
      if (!mounted.current) return
      const boxes = select(first.cands, defaultTune(model.conf))
      const ms = first.ms, key = Date.now(), bundleCode = code.trim().toUpperCase()
      setDiagnostic(makeDiagnostic(model, mode, img, first, boxes.length, 0))
      bitmap.current = img; retained = true
      setShot({ key, img, first, countId: null, saveFailed: false, code: bundleCode })
      setStatus(`${ms} ms`)
      if (demo) return

      // JPEG valmib enne luku vabastamist; seejärel võib foto ohutult tühistada.
      // Võrgusalvestus jätkub taustal ja hiline vastus ei taasta tühistatud fotot.
      try {
        const photo = await toJpeg(img, 2048)
        const { width, height } = img
        const predicted: Det[] = boxes.map(b => ({ ...clamp(toOriginal(b, width, height)), confidence: round(b.s), status: 'predicted' }))
        finish(token)
        if (!mounted.current) return
        const bid = await bundleId(bundleCode)
        const countId = await saveCount({ photo: photo.blob, width: photo.w, height: photo.h, modelTag: model.tag, conf: model.conf, predicted, latencyMs: ms, bundleId: bid ?? undefined })
        if (mounted.current) setShot(s => s && s.key === key ? { ...s, countId } : s)
      } catch (err) {
        console.error(err)
        const msg = reportError('salvestamine', err)
        if (mounted.current) setShot(s => s && s.key === key ? { ...s, saveFailed: true, saveError: msg } : s)
      }
    } catch (err) {
      console.error(err)
      reportError('tuvastamine', err)
      if (mounted.current) {
        setShot(null); setLast(null)
        setDiagnostic({ model, mode, backend: backend ?? undefined, image: img ? `${img.width} × ${img.height}` : 'avamata', failure: inferenceFailure(err, img) })
        setStatus(`Tuvastamine ebaõnnestus: ${errorText(err)} Tulemust ei salvestatud. ${mode === 'auto' ? 'Proovi ühilduvusrežiimi ja laadi mudel uuesti.' : 'Proovi uuesti või kopeeri diagnostika.'}`)
      }
    } finally {
      if (!retained) img?.close()
      finish(token)
    }
  }

  // kontrastivõimenduse muutmisel jookseb mudel samal fotol uuesti
  const shotImg = shot?.img
  const rerun = useCallback(async (contrast: number) => {
    if (!shotImg || !model) throw new Error('Foto või mudel puudub.')
    const token = begin(); if (!token) throw new Error('Eelmine arvutus veel kestab. Proovi hetke pärast uuesti.')
    try {
      const result = await infer(shotImg, work.current!, contrast)
      if (mounted.current) {
        setDiagnostic(makeDiagnostic(model, mode, shotImg, result, select(result.cands, defaultTune(model.conf)).length, contrast))
        setCopyStatus('')
      }
      return result
    } catch (err) {
      if (mounted.current) {
        setDiagnostic({ model, mode, backend: backend ?? undefined, image: `${shotImg.width} × ${shotImg.height}`, failure: inferenceFailure(err, shotImg), contrast })
        setCopyStatus('')
      }
      throw err
    } finally { finish(token) }
  }, [shotImg, model, mode, backend, begin, finish])

  function clearShot() {
    if (operation.current) return false
    closePhoto()
    return true
  }
  function onConfirmed(img: ImageBitmap, count: number) {
    if (!mounted.current || img !== bitmap.current) return
    if (operation.current) { pendingConfirmation.current = { img, count }; return }
    finishConfirmation(count)
  }

  const diagnosticText = diagnostic ? formatDiagnostic(diagnostic) : ''
  async function copyDiagnostic() {
    try { await navigator.clipboard.writeText(diagnosticText); setCopyStatus('Diagnostika kopeeritud.') }
    catch { setCopyStatus('Kopeerimine ei õnnestunud. Vali allolev tekst ja kopeeri käsitsi.') }
  }

  return (
    <>
      <div className="hint">Rakendus {APP_VERSION}{model && <> · Mudel <b>{model.tag}</b> · fail <code>{model.file}</code></>}</div>
      {!shot && <>
        <label className="compatibility">
          <input type="checkbox" checked={mode === 'wasm'} disabled={busy} onChange={e => changeMode(e.target.checked)} />
          Ühilduvusrežiim (ilma GPU-kiirenduseta)
        </label>
        <div className="hint">Režiimi muutmisel tuleb mudel uuesti laadida. Ühilduvusrežiim võib olla aeglasem.</div>
        <button className="btn" onClick={onLoad} disabled={!!model || busy}>1 · Laadi mudel</button>
        <input className="code" placeholder="Kimbu kood (valikuline)" value={code} autoCapitalize="characters"
               autoComplete="off" spellCheck={false} disabled={busy} onChange={e => setCode(e.target.value.toUpperCase())} />
        <div className="row2">
          <label className="btn sec" style={{ textAlign: 'center', opacity: model && !busy ? 1 : .5 }}>2 · Pildista
            <input type="file" accept="image/*" capture="environment" hidden disabled={!model || busy} onChange={onPhoto} />
          </label>
          <label className="btn sec" style={{ textAlign: 'center', opacity: model && !busy ? 1 : .5 }}>või vali foto
            <input type="file" accept="image/*" hidden disabled={!model || busy} onChange={onPhoto} />
          </label>
        </div>
        {last != null && <div className="status ok center">✓ Kinnitatud: {last}</div>}
      </>}
      <div className="status" role="status">{status}</div>
      {diagnostic && <details className="tune diagnostics">
        <summary>Diagnostika</summary>
        <p className="hint">Viimase tuvastuskatse andmed. Kui WebGPU on saadaval, võib osa arvutusest siiski toimuda protsessoril.</p>
        <textarea readOnly aria-label="Diagnostika tekst" value={diagnosticText} rows={13} spellCheck={false} />
        <button className="btn sec small-btn" onClick={copyDiagnostic}>Kopeeri diagnostika</button>
        <div className="status" role="status">{copyStatus}</div>
      </details>}
      {shot && <>
        {select(shot.first.cands, defaultTune(model!.conf)).length === 0 && <div className="warn">
          Mudel ei leidnud praeguse lävega otsi. Null võib olla õige tulemus. Kui fotol on nähtavad otsad,
          kontrolli pilti ja tundlikkust.{mode === 'auto' ? ' Võid tühistada, valida ühilduvusrežiimi, laadida mudeli uuesti ning proovida sama fotot.' : ' Kui tulemus tundub vale, kopeeri diagnostika.'}
        </div>}
        {shot.code && <div className="status center">Kimp: <b>{shot.code}</b></div>}
        <fieldset className="review-guard" disabled={busy}>
          <Review key={shot.key} img={shot.img} first={shot.first} conf={model!.conf} rerun={rerun}
                countId={shot.countId} saveFailed={shot.saveFailed} onDone={count => onConfirmed(shot.img, count)}
                demo={demo} code={shot.code} modelTag={model!.tag} />
        </fieldset>
        {shot.saveFailed && <div className="error">Foto salvestamine ebaõnnestus: {shot.saveError}</div>}
        <button className="link" disabled={busy} onClick={() => { if (clearShot()) setStatus('Pildista uuesti või muuda ühilduvusrežiimi.') }}>Tühista ja pildista uuesti</button>
      </>}
      <canvas ref={work} width={1024} height={1024} hidden />
    </>
  )
}

type Shot = { key: number; img: ImageBitmap; first: Inference; countId: string | null; saveFailed: boolean; saveError?: string; code: string }

type Diagnostic = {
  model: Model; mode: 'auto' | 'wasm'; image: string; failure?: string; contrast?: number
  backend?: 'webgpu' | 'wasm'; result?: Inference['diagnostics']; ms?: number; count?: number
}
function makeDiagnostic(model: Model, mode: 'auto' | 'wasm', img: ImageBitmap, result: Inference, count: number, contrast: number): Diagnostic {
  return { model, mode, image: `${img.width} × ${img.height}`, result: result.diagnostics, ms: result.ms, count, contrast }
}
function formatDiagnostic(d: Diagnostic) {
  const backend = d.result?.backend ?? d.backend
  return [
    `Rakendus: ${APP_VERSION}`,
    `Mudel: ${d.model.tag}`,
    `Mudelifail: ${d.model.file}`,
    `Režiim: ${d.mode === 'wasm' ? 'ühilduvus (WASM / CPU)' : 'automaatne'}`,
    `Arvutusrada: ${backend === 'webgpu' ? 'WebGPU, WASM-varuga' : backend === 'wasm' ? 'WASM / CPU' : 'teadmata'}`,
    `Foto mõõtmed: ${d.image}`,
    `Kontrast: ${d.contrast ?? 0}`,
    `Olek: ${d.failure ? 'tuvastamine ebaõnnestus' : 'tuvastamine lõpetatud'}`,
    ...(d.failure ? [`Vea põhjus: ${d.failure}`] : []),
    ...(d.result ? [
      `Väljundi kuju: [${d.result.outputShape.join(', ')}]`,
      `Suurim skoor: ${d.result.maxScore.toFixed(6)}`,
      `Kandidaate (vähemalt 0,05): ${d.result.candidates}`,
      `Loendus mudeli vaikeseadetega: ${d.count}`,
      `Mudeli lävi: ${d.model.conf}`,
      `Aeg: ${d.ms} ms`,
    ] : []),
  ].join('\n')
}
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err)
function inferenceFailure(err: unknown, img: ImageBitmap | null) {
  if (!img) return 'Foto avamine ebaõnnestus.'
  if (err instanceof ModelOutputError) return err.message
  return 'Mudeli käivitamine või foto töötlemine ebaõnnestus.'
}

/** Foto JPEG-iks, pikem külg max `max` px (~1 MB) – Storage'i tasuta 1 GB jaoks. */
async function toJpeg(img: ImageBitmap, max: number) {
  const r = Math.min(1, max / Math.max(img.width, img.height))
  const w = Math.round(img.width * r), h = Math.round(img.height * r)
  const c = document.createElement('canvas'); c.width = w; c.height = h
  c.getContext('2d')!.drawImage(img, 0, 0, w, h)
  const blob = await new Promise<Blob>((ok, fail) => c.toBlob(b => b ? ok(b) : fail(new Error('toBlob')), 'image/jpeg', 0.85))
  return { blob, w, h }
}

// Andmebaas lubab ainult 0–1; serva-kastid võivad pildist natuke välja ulatuda.
const c01 = (v: number) => Math.min(1, Math.max(0, v))
const clamp = (d: { cx: number; cy: number; w: number; h: number }) => ({ cx: c01(d.cx), cy: c01(d.cy), w: c01(d.w), h: c01(d.h) })
const round = (v: number) => Math.round(v * 1000) / 1000
