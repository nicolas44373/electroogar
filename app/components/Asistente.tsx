'use client'
// Asistente con IA: botón flotante + panel de chat disponible en todas las pantallas.
// Habla con /api/asistente (Claude + herramientas sobre la base de datos).

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Sparkles, X, Send, Mic, MicOff, RotateCcw, Check, Ban, MessageCircle, AlertTriangle } from 'lucide-react'

type MensajeAPI = { role: 'user' | 'assistant'; content: unknown }

type EstadoPropuesta = 'pendiente' | 'guardando' | 'hecho' | 'cancelado' | 'error'

type Item =
  | { id: string; tipo: 'usuario'; texto: string }
  | { id: string; tipo: 'asistente'; texto: string }
  | { id: string; tipo: 'error'; texto: string }
  | { id: string; tipo: 'whatsapp'; enlaces: { cliente: string; telefono: string; enlace: string; mensaje: string }[] }
  | {
      id: string
      tipo: 'propuesta'
      herramienta: string
      entrada: unknown
      titulo: string
      detalles: string[]
      estado: EstadoPropuesta
      resultado?: string
    }

const SUGERENCIAS = [
  '¿Quién tiene que pagar hoy?',
  '¿Cuánto me deben en total?',
  'Clientes atrasados más de 7 días',
  '¿Cuánto cobré este mes?',
  'Mandale un recordatorio por WhatsApp a los que pagan hoy',
  '¿Qué cobro mañana?',
]

const CLAVE_GUARDADO = 'asistente-conversacion-v1'
const nuevoId = () => Math.random().toString(36).slice(2) + Date.now().toString(36)

// ─── Texto con formato simple (negrita, cursiva, listas, enlaces) ───────────────

function enLinea(texto: string): ReactNode[] {
  // Sin lookbehind en la regex: los iPhone con Safari viejo no lo soportan
  const partes = texto.split(/(\*\*[^*]+\*\*|https?:\/\/[^\s)]+|_[^_\n]{2,}_)/g)
  return partes.map((p, i) => {
    if (!p) return null
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={i} className="font-semibold">{p.slice(2, -2)}</strong>
    if (/^https?:\/\//.test(p))
      return (
        <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="underline text-primary break-all">
          {p.includes('google.com/maps') ? 'Ver en el mapa' : p}
        </a>
      )
    if (p.length > 2 && p.startsWith('_') && p.endsWith('_')) return <em key={i}>{p.slice(1, -1)}</em>
    return <span key={i}>{p}</span>
  })
}

function TextoFormateado({ texto }: { texto: string }) {
  const lineas = texto.replace(/\r/g, '').split('\n')
  const bloques: ReactNode[] = []
  let lista: { ordenada: boolean; items: string[] } | null = null

  const cerrarLista = () => {
    if (!lista) return
    const Etiqueta = lista.ordenada ? 'ol' : 'ul'
    bloques.push(
      <Etiqueta key={bloques.length} className={`${lista.ordenada ? 'list-decimal' : 'list-disc'} pl-5 space-y-0.5`}>
        {lista.items.map((it, i) => <li key={i}>{enLinea(it)}</li>)}
      </Etiqueta>
    )
    lista = null
  }

  for (const linea of lineas) {
    const vineta = linea.match(/^\s*[-•*]\s+(.*)$/)
    const numerada = linea.match(/^\s*\d+[.)]\s+(.*)$/)
    if (vineta || numerada) {
      const ordenada = !!numerada
      if (lista && lista.ordenada !== ordenada) cerrarLista()
      if (!lista) lista = { ordenada, items: [] }
      lista.items.push((vineta || numerada)![1])
      continue
    }
    cerrarLista()
    if (!linea.trim()) continue
    const titulo = linea.match(/^#{1,6}\s+(.*)$/)
    bloques.push(
      <p key={bloques.length} className={titulo ? 'font-semibold' : undefined}>
        {enLinea(titulo ? titulo[1] : linea)}
      </p>
    )
  }
  cerrarLista()
  return <div className="space-y-2 text-sm leading-relaxed break-words">{bloques}</div>
}

// ─── Componente ──────────────────────────────────────────────────────────────────

export default function Asistente() {
  const [abierto, setAbierto] = useState(false)
  const [items, setItems] = useState<Item[]>([])
  const [historial, setHistorial] = useState<MensajeAPI[]>([])
  const [entrada, setEntrada] = useState('')
  const [pensando, setPensando] = useState(false)
  const [estado, setEstado] = useState('')
  const [escuchando, setEscuchando] = useState(false)
  const [vozDisponible, setVozDisponible] = useState(false)

  const finRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const reconocimientoRef = useRef<any>(null)
  const historialRef = useRef<MensajeAPI[]>([])
  historialRef.current = historial

  // Recuperar la conversación de esta sesión del navegador
  useEffect(() => {
    try {
      const guardado = sessionStorage.getItem(CLAVE_GUARDADO)
      if (guardado) {
        const { items: i, historial: h } = JSON.parse(guardado)
        if (Array.isArray(i)) setItems(i.map((x: Item) => (x.tipo === 'propuesta' && x.estado === 'guardando' ? { ...x, estado: 'pendiente' } : x)))
        if (Array.isArray(h)) setHistorial(h)
      }
    } catch {}
    const w = window as any
    setVozDisponible(!!(w.SpeechRecognition || w.webkitSpeechRecognition))
  }, [])

  useEffect(() => {
    try {
      sessionStorage.setItem(CLAVE_GUARDADO, JSON.stringify({ items, historial }))
    } catch {}
  }, [items, historial])

  useEffect(() => {
    finRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [items, estado, abierto])

  useEffect(() => {
    if (abierto) setTimeout(() => textareaRef.current?.focus(), 150)
  }, [abierto])

  // Cerrar con Escape
  useEffect(() => {
    if (!abierto) return
    const alTeclear = (e: KeyboardEvent) => e.key === 'Escape' && setAbierto(false)
    window.addEventListener('keydown', alTeclear)
    return () => window.removeEventListener('keydown', alTeclear)
  }, [abierto])

  const agregar = (item: Item) => setItems((prev) => [...prev, item])

  const enviar = async (textoCrudo?: string) => {
    const texto = (textoCrudo ?? entrada).trim()
    if (!texto || pensando) return
    setEntrada('')
    reconocimientoRef.current?.stop?.()
    agregar({ id: nuevoId(), tipo: 'usuario', texto })

    const mensajes: MensajeAPI[] = [...historialRef.current, { role: 'user', content: texto }]
    setHistorial(mensajes)
    setPensando(true)
    setEstado('Pensando…')

    try {
      const res = await fetch('/api/asistente', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mensajes }),
      })
      if (!res.ok || !res.body) {
        const cuerpo = await res.json().catch(() => null)
        throw new Error(cuerpo?.error || 'No se pudo conectar con el asistente.')
      }

      const lector = res.body.getReader()
      const decodificador = new TextDecoder()
      let resto = ''
      let terminoBien = false

      const procesar = (linea: string) => {
        if (!linea.trim()) return
        const ev = JSON.parse(linea)
        if (ev.tipo === 'estado') setEstado(ev.texto)
        else if (ev.tipo === 'texto') { agregar({ id: nuevoId(), tipo: 'asistente', texto: ev.texto }); setEstado('Pensando…') }
        else if (ev.tipo === 'whatsapp') agregar({ id: nuevoId(), tipo: 'whatsapp', enlaces: ev.enlaces })
        else if (ev.tipo === 'propuesta')
          agregar({ id: nuevoId(), tipo: 'propuesta', herramienta: ev.herramienta, entrada: ev.entrada, titulo: ev.titulo, detalles: ev.detalles, estado: 'pendiente' })
        else if (ev.tipo === 'error') agregar({ id: nuevoId(), tipo: 'error', texto: ev.texto })
        else if (ev.tipo === 'fin') { setHistorial(ev.mensajes); terminoBien = true }
      }

      while (true) {
        const { done, value } = await lector.read()
        if (done) break
        resto += decodificador.decode(value, { stream: true })
        const lineas = resto.split('\n')
        resto = lineas.pop() || ''
        lineas.forEach(procesar)
      }
      procesar(resto)

      // Si falló a mitad de camino, se descarta la última pregunta del historial para poder reintentar
      if (!terminoBien) setHistorial((h) => h.slice(0, -1))
    } catch (error) {
      setHistorial((h) => h.slice(0, -1))
      agregar({ id: nuevoId(), tipo: 'error', texto: error instanceof Error ? error.message : 'Error de conexión.' })
    } finally {
      setPensando(false)
      setEstado('')
    }
  }

  const actualizarPropuesta = (id: string, cambios: Partial<Extract<Item, { tipo: 'propuesta' }>>) =>
    setItems((prev) => prev.map((it) => (it.id === id && it.tipo === 'propuesta' ? { ...it, ...cambios } : it)))

  // Avisa al asistente lo que pasó, para que lo tenga en cuenta en la próxima pregunta
  const anotarEnHistorial = (nota: string) =>
    setHistorial((h) => (h.length ? [...h, { role: 'user', content: `[Sistema] ${nota}` }] : h))

  const confirmar = async (item: Extract<Item, { tipo: 'propuesta' }>) => {
    actualizarPropuesta(item.id, { estado: 'guardando' })
    try {
      const res = await fetch('/api/asistente/confirmar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ herramienta: item.herramienta, entrada: item.entrada }),
      })
      const r = await res.json().catch(() => ({ ok: false, mensaje: 'Respuesta inválida del servidor.' }))
      if (r.ok) {
        actualizarPropuesta(item.id, { estado: 'hecho', resultado: r.mensaje })
        anotarEnHistorial(`La persona CONFIRMÓ "${item.titulo}". Se guardó: ${r.mensaje}${r.datos ? ` Datos: ${JSON.stringify(r.datos)}` : ''}`)
        window.dispatchEvent(new CustomEvent('asistente:datos-cambiados'))
      } else {
        actualizarPropuesta(item.id, { estado: 'error', resultado: r.mensaje })
        anotarEnHistorial(`La persona intentó confirmar "${item.titulo}" pero falló: ${r.mensaje}`)
      }
    } catch {
      actualizarPropuesta(item.id, { estado: 'error', resultado: 'No se pudo conectar. Probá de nuevo.' })
    }
  }

  const cancelar = (item: Extract<Item, { tipo: 'propuesta' }>) => {
    actualizarPropuesta(item.id, { estado: 'cancelado' })
    anotarEnHistorial(`La persona CANCELÓ "${item.titulo}". No se guardó nada.`)
  }

  const nuevaConversacion = () => {
    if (pensando) return
    setItems([])
    setHistorial([])
    setEntrada('')
  }

  const alternarVoz = () => {
    if (escuchando) { reconocimientoRef.current?.stop(); return }
    const w = window as any
    const Reconocimiento = w.SpeechRecognition || w.webkitSpeechRecognition
    if (!Reconocimiento) return
    const rec = new Reconocimiento()
    rec.lang = 'es-AR'
    rec.interimResults = true
    rec.continuous = false
    const base = entrada ? entrada.trimEnd() + ' ' : ''
    rec.onresult = (e: any) => {
      let dicho = ''
      for (let i = 0; i < e.results.length; i++) dicho += e.results[i][0].transcript
      setEntrada(base + dicho)
    }
    rec.onend = () => setEscuchando(false)
    rec.onerror = () => setEscuchando(false)
    reconocimientoRef.current = rec
    setEscuchando(true)
    rec.start()
  }

  const alTeclear = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      enviar()
    }
  }

  // Altura automática del cuadro de texto
  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 140) + 'px'
  }, [entrada])

  return (
    <>
      {/* Botón flotante */}
      {!abierto && (
        <button
          onClick={() => setAbierto(true)}
          className="fixed z-40 right-4 bottom-4 sm:right-6 sm:bottom-6 flex items-center justify-center gap-2 w-14 h-14 sm:w-auto sm:pl-4 sm:pr-5 rounded-full bg-primary text-on-primary shadow-e3 hover:bg-primary-hover transition-colors print:hidden"
          style={{ marginBottom: 'env(safe-area-inset-bottom)' }}
          aria-label="Abrir asistente"
          title="Asistente"
        >
          <Sparkles className="w-6 h-6 sm:w-5 sm:h-5" />
          <span className="hidden sm:inline text-sm font-semibold">Asistente</span>
        </button>
      )}

      {abierto && (
        <>
          <div className="hidden sm:block fixed inset-0 z-50 bg-slate-950/30" onClick={() => setAbierto(false)} aria-hidden="true" />
          <section
            role="dialog"
            aria-label="Asistente"
            className="fixed z-50 inset-0 sm:inset-auto sm:right-6 sm:bottom-6 sm:w-[420px] sm:h-[min(720px,calc(100vh-48px))] flex flex-col bg-canvas sm:rounded-xl sm:border sm:border-line shadow-e3 overflow-hidden print:hidden"
          >
            {/* Encabezado */}
            <header className="flex items-center gap-3 px-4 h-14 flex-shrink-0 bg-primary text-on-primary" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
              <div className="icon-tile w-9 h-9 bg-white/15">
                <Sparkles className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0 leading-tight">
                <p className="font-semibold text-sm">Asistente</p>
                <p className="text-xs opacity-80 truncate">Consultá clientes, cobros y ventas</p>
              </div>
              <button
                onClick={nuevaConversacion}
                disabled={pensando || items.length === 0}
                className="inline-flex items-center justify-center w-10 h-10 rounded-lg hover:bg-white/10 disabled:opacity-40 transition-colors"
                aria-label="Nueva conversación"
                title="Nueva conversación"
              >
                <RotateCcw className="w-5 h-5" />
              </button>
              <button
                onClick={() => setAbierto(false)}
                className="inline-flex items-center justify-center w-10 h-10 rounded-lg hover:bg-white/10 transition-colors"
                aria-label="Cerrar asistente"
              >
                <X className="w-5 h-5" />
              </button>
            </header>

            {/* Conversación */}
            <div className="flex-1 overflow-y-auto px-3 py-4 space-y-3" aria-live="polite">
              {items.length === 0 && (
                <div className="px-1 pt-2">
                  <p className="text-base font-semibold text-fg">¡Hola! 👋 ¿En qué te ayudo?</p>
                  <p className="text-sm text-muted mt-1">
                    Preguntame por cualquier cliente, lo que debe, quién paga hoy, o pedime que cargue una venta, un cobro o un cliente nuevo.
                    Antes de guardar cualquier cosa te pido confirmación.
                  </p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {SUGERENCIAS.map((s) => (
                      <button
                        key={s}
                        onClick={() => enviar(s)}
                        className="text-left text-sm px-3 py-2 rounded-xl border border-line bg-surface text-fg hover:border-primary/50 hover:bg-primary/5 transition-colors"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {items.map((item) => {
                if (item.tipo === 'usuario')
                  return (
                    <div key={item.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-primary text-on-primary px-3.5 py-2 text-sm whitespace-pre-wrap break-words">
                        {item.texto}
                      </div>
                    </div>
                  )

                if (item.tipo === 'asistente')
                  return (
                    <div key={item.id} className="flex">
                      <div className="max-w-[92%] rounded-2xl rounded-bl-md bg-surface border border-line text-fg px-3.5 py-2.5">
                        <TextoFormateado texto={item.texto} />
                      </div>
                    </div>
                  )

                if (item.tipo === 'error')
                  return (
                    <div key={item.id} className="alert-danger" role="alert">
                      <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                      <span className="text-sm">{item.texto}</span>
                    </div>
                  )

                if (item.tipo === 'whatsapp')
                  return (
                    <div key={item.id} className="rounded-xl border border-line bg-surface p-3 space-y-2">
                      <p className="text-xs font-semibold text-muted flex items-center gap-1.5">
                        <MessageCircle className="w-4 h-4" /> WhatsApp listo para enviar
                      </p>
                      {item.enlaces.map((e, i) => (
                        <div key={i} className="rounded-lg bg-surface-2 p-2.5">
                          <a
                            href={e.enlace}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center justify-center gap-2 w-full min-h-[44px] rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-white text-sm font-semibold transition-colors"
                          >
                            <MessageCircle className="w-4 h-4" />
                            {e.cliente}
                          </a>
                          {e.mensaje && <p className="text-xs text-muted mt-2 whitespace-pre-wrap">{e.mensaje}</p>}
                        </div>
                      ))}
                    </div>
                  )

                // Propuesta de cambio
                const colorBorde =
                  item.estado === 'hecho' ? 'border-success' : item.estado === 'error' ? 'border-danger' : item.estado === 'cancelado' ? 'border-line opacity-70' : 'border-primary'
                return (
                  <div key={item.id} className={`rounded-xl border-2 ${colorBorde} bg-surface p-3.5`}>
                    <p className="text-sm font-semibold text-fg">{item.titulo}</p>
                    <ul className="mt-2 space-y-1 text-sm text-fg">
                      {item.detalles.map((d, i) => <li key={i} className="break-words">{d}</li>)}
                    </ul>

                    {(item.estado === 'pendiente' || item.estado === 'guardando') && (
                      <div className="mt-3 flex gap-2">
                        <button onClick={() => confirmar(item)} disabled={item.estado === 'guardando'} className="btn-primary flex-1">
                          {item.estado === 'guardando' ? <><span className="spinner" /> Guardando…</> : <><Check className="w-4 h-4" /> Confirmar</>}
                        </button>
                        <button onClick={() => cancelar(item)} disabled={item.estado === 'guardando'} className="btn-secondary">
                          <Ban className="w-4 h-4" /> Cancelar
                        </button>
                      </div>
                    )}
                    {item.estado === 'hecho' && (
                      <p className="mt-3 text-sm font-medium text-success-text flex items-center gap-1.5">
                        <Check className="w-4 h-4" /> {item.resultado || 'Guardado'}
                      </p>
                    )}
                    {item.estado === 'cancelado' && <p className="mt-3 text-sm text-muted">Cancelado. No se guardó nada.</p>}
                    {item.estado === 'error' && (
                      <div className="mt-3 space-y-2">
                        <p className="text-sm text-danger-text">No se pudo guardar: {item.resultado}</p>
                        <button onClick={() => confirmar(item)} className="btn-secondary btn-sm">Reintentar</button>
                      </div>
                    )}
                  </div>
                )
              })}

              {pensando && (
                <div className="flex items-center gap-2 px-1 text-sm text-muted" role="status">
                  <span className="spinner" />
                  <span>{estado || 'Pensando…'}</span>
                </div>
              )}
              <div ref={finRef} />
            </div>

            {/* Escribir */}
            <form
              onSubmit={(e) => { e.preventDefault(); enviar() }}
              className="flex-shrink-0 border-t border-line bg-surface p-2.5 flex items-end gap-2"
              style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom))' }}
            >
              {vozDisponible && (
                <button
                  type="button"
                  onClick={alternarVoz}
                  className={`inline-flex items-center justify-center w-11 h-11 flex-shrink-0 rounded-full transition-colors ${
                    escuchando ? 'bg-danger text-white animate-pulse' : 'bg-surface-2 text-fg hover:bg-line'
                  }`}
                  aria-label={escuchando ? 'Dejar de escuchar' : 'Dictar por voz'}
                  title={escuchando ? 'Dejar de escuchar' : 'Dictar por voz'}
                >
                  {escuchando ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
                </button>
              )}
              <label htmlFor="asistente-entrada" className="sr-only">Mensaje para el asistente</label>
              <textarea
                id="asistente-entrada"
                ref={textareaRef}
                value={entrada}
                onChange={(e) => setEntrada(e.target.value)}
                onKeyDown={alTeclear}
                rows={1}
                placeholder={escuchando ? 'Te escucho…' : 'Escribí tu consulta…'}
                className="input flex-1 resize-none min-h-[44px] py-2.5"
              />
              <button
                type="submit"
                disabled={pensando || !entrada.trim()}
                className="inline-flex items-center justify-center w-11 h-11 flex-shrink-0 rounded-full bg-primary text-on-primary hover:bg-primary-hover disabled:opacity-40 transition-colors"
                aria-label="Enviar"
              >
                <Send className="w-5 h-5" />
              </button>
            </form>
          </section>
        </>
      )}
    </>
  )
}
