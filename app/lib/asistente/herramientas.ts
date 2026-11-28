// Herramientas del asistente: lo que Claude puede consultar y hacer en la app.
// Se ejecutan en el servidor (app/api/asistente) contra la misma base de Supabase.
//
// - Las de CONSULTA se ejecutan directo.
// - Las que MODIFICAN datos nunca guardan solas: arman una "propuesta" que la persona
//   ve en el chat y recién se guarda cuando toca "Confirmar" (app/api/asistente/confirmar).

import type Anthropic from '@anthropic-ai/sdk'
import { supabase } from '@/app/lib/supabase'
import { enlaceWhatsApp, telefonoWhatsApp } from '@/app/lib/whatsapp'
import { fechasDeCuotas } from '@/app/lib/cuotas'
import { sincronizarEstadoTransaccion } from '@/app/lib/estadoTransaccion'

// ─── Fechas en hora de Argentina (el servidor puede estar en UTC) ───────────────

const ZONA = 'America/Argentina/Buenos_Aires'

export function hoyAR(): string {
  // en-CA formatea como YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

export function contextoFechaAR(): string {
  const ahora = new Date()
  const fecha = new Intl.DateTimeFormat('es-AR', {
    timeZone: ZONA, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
  }).format(ahora)
  const hora = new Intl.DateTimeFormat('es-AR', { timeZone: ZONA, hour: '2-digit', minute: '2-digit', hour12: false }).format(ahora)
  return `Hoy es ${fecha} (${hoyAR()}), son las ${hora} en Argentina.`
}

const aDia = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number)
  return Date.UTC(y, m - 1, d) / 86400000
}
/** Días desde `desde` hasta `hasta` (positivo si `hasta` es posterior). */
const diasEntre = (desde: string, hasta: string) => Math.round(aDia(hasta) - aDia(desde))

const sumarDias = (iso: string, dias: number) => {
  const [y, m, d] = iso.split('-').map(Number)
  const f = new Date(Date.UTC(y, m - 1, d + dias))
  return f.toISOString().slice(0, 10)
}

const esFecha = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

const fechaLinda = (iso?: string | null) => {
  if (!iso) return '—'
  const [y, m, d] = iso.slice(0, 10).split('-')
  return `${d}/${m}/${y}`
}

const pesos = (n: number) =>
  new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 2 }).format(n || 0)

const redondear = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

// ─── Ayudas de datos ─────────────────────────────────────────────────────────────

const uno = <T,>(x: T | T[] | null | undefined): T | undefined => (Array.isArray(x) ? x[0] : x ?? undefined)

const ESTADOS_ABIERTOS = ['pendiente', 'parcial', 'reprogramado']

/** Trae todas las filas de una consulta (Supabase devuelve como máximo 1000 por vez). */
async function todas<T = any>(armar: (desde: number, hasta: number) => PromiseLike<{ data: any; error: any }>): Promise<T[]> {
  const filas: T[] = []
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await armar(desde, desde + 999)
    if (error) throw new Error(error.message)
    if (!data || data.length === 0) break
    filas.push(...data)
    if (data.length < 1000) break
  }
  return filas
}

/** Importe total de una cuota: el propio de la cuota (o el de la operación) + intereses por mora. */
function importeCuota(pago: any, transaccion?: any): number {
  const base = pago.monto_cuota && pago.monto_cuota > 0 ? pago.monto_cuota : transaccion?.monto_cuota || 0
  return Number(base) + Number(pago.intereses_mora || 0)
}

/** Lo que falta pagar de una cuota (0 si ya está pagada). */
function restanteCuota(pago: any, transaccion?: any): number {
  if (!ESTADOS_ABIERTOS.includes(pago.estado)) return 0
  return Math.max(0, redondear(importeCuota(pago, transaccion) - Number(pago.monto_pagado || 0)))
}

const nombreCompleto = (c: any) => [c?.nombre, c?.apellido].filter(Boolean).join(' ').trim() || 'Sin nombre'

const nombreOperacion = (t: any) => {
  const producto = uno<any>(t?.producto)?.nombre
  if (producto) return producto
  if (t?.tipo_transaccion === 'prestamo') return 'Préstamo de dinero'
  return t?.descripcion || 'Venta'
}

const normalizar = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()

async function obtenerCliente(clienteId: string) {
  const { data, error } = await supabase.from('clientes').select('*').eq('id', clienteId).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new Error('No encontré ese cliente. Buscalo primero con buscar_clientes para tener su id.')
  return data
}

// ─── Tipos ───────────────────────────────────────────────────────────────────────

export type EventoUI =
  | { tipo: 'whatsapp'; enlaces: { cliente: string; telefono: string; enlace: string; mensaje: string }[] }
  | { tipo: 'propuesta'; id: string; herramienta: string; entrada: any; titulo: string; detalles: string[] }

type ResultadoConsulta = { resultado: unknown; evento?: EventoUI }

interface HerramientaConsulta {
  tipo: 'consulta'
  definicion: Anthropic.Beta.BetaTool
  estado: string // texto que ve la persona mientras se ejecuta
  ejecutar: (entrada: any) => Promise<ResultadoConsulta>
}

interface HerramientaCambio {
  tipo: 'cambio'
  definicion: Anthropic.Beta.BetaTool
  estado: string
  /** Valida y describe el cambio sin guardar nada. Lanza Error con el motivo si no se puede. */
  preparar: (entrada: any) => Promise<{ titulo: string; detalles: string[] }>
  /** Guarda el cambio (solo después de que la persona confirmó). */
  ejecutar: (entrada: any) => Promise<{ mensaje: string; datos?: unknown }>
}

type Herramienta = HerramientaConsulta | HerramientaCambio

const esquema = (properties: Record<string, any>, required: string[] = []) => ({
  type: 'object' as const,
  properties,
  required,
  additionalProperties: false,
})

const texto = (description: string) => ({ type: 'string', description })
const numero = (description: string) => ({ type: 'number', description })
const fecha = (description: string) => ({ type: 'string', description: `${description} Formato YYYY-MM-DD.` })

// ─── CONSULTAS ───────────────────────────────────────────────────────────────────

const buscarClientes: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Buscando clientes…',
  definicion: {
    name: 'buscar_clientes',
    description:
      'Busca clientes por nombre, apellido, DNI, teléfono o dirección (no distingue acentos ni mayúsculas). ' +
      'Usala SIEMPRE antes de cualquier otra acción sobre un cliente para obtener su id. ' +
      'Si hay varios resultados parecidos, preguntá cuál es antes de seguir.',
    input_schema: esquema({ texto: texto('Lo que se busca, ej: "juan perez", "30111222", "381555".') }, ['texto']),
  },
  async ejecutar({ texto }) {
    const clientes = await todas((d, h) =>
      supabase.from('clientes').select('id, nombre, apellido, documento, telefono, direccion').order('nombre').range(d, h)
    )
    const palabras = normalizar(String(texto || '')).split(/\s+/).filter(Boolean)
    const soloDigitos = String(texto || '').replace(/\D/g, '')
    const encontrados = clientes.filter((c: any) => {
      const pajar = normalizar([c.nombre, c.apellido, c.documento, c.telefono, c.direccion].filter(Boolean).join(' '))
      if (palabras.every((p) => pajar.includes(p))) return true
      // Teléfonos/DNI escritos con o sin guiones o espacios
      if (soloDigitos.length >= 4) {
        const digitos = `${c.documento || ''} ${c.telefono || ''}`.replace(/[^\d ]/g, '')
        return digitos.replace(/ /g, '').includes(soloDigitos)
      }
      return false
    })
    return {
      resultado: {
        cantidad: encontrados.length,
        clientes: encontrados.slice(0, 20).map((c: any) => ({
          id: c.id,
          nombre: nombreCompleto(c),
          documento: c.documento || null,
          telefono: c.telefono || null,
          direccion: c.direccion || null,
        })),
        nota: encontrados.length > 20 ? 'Hay más de 20 coincidencias: pedí más datos para afinar la búsqueda.' : undefined,
      },
    }
  },
}

const verCliente: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Revisando la cuenta del cliente…',
  definicion: {
    name: 'ver_cliente',
    description:
      'Ficha completa de un cliente: datos de contacto y TODAS sus ventas y préstamos con saldo pendiente, ' +
      'cuotas pagadas/pendientes, cuotas vencidas, cuánto tiene que pagar hoy para ponerse al día y próxima cuota. ' +
      'Sirve para: "¿cuánto debe X?", "¿qué productos debe?", "¿qué préstamos tiene?", "¿cuánto tiene que abonar hoy?".',
    input_schema: esquema({ cliente_id: texto('id del cliente (de buscar_clientes).') }, ['cliente_id']),
  },
  async ejecutar({ cliente_id }) {
    const cliente = await obtenerCliente(cliente_id)
    const { data: transacciones, error } = await supabase
      .from('transacciones')
      .select('*, producto:productos(nombre), pagos(*)')
      .eq('cliente_id', cliente_id)
      .order('created_at', { ascending: false })
    if (error) throw new Error(error.message)

    const hoy = hoyAR()
    let deudaTotal = 0
    let vencidoTotal = 0
    let venceHoyTotal = 0

    const operaciones = (transacciones || []).map((t: any) => {
      const pagos = [...(t.pagos || [])].sort((a: any, b: any) => (a.numero_cuota || 0) - (b.numero_cuota || 0) || String(a.fecha_vencimiento).localeCompare(String(b.fecha_vencimiento)))
      const abiertas = pagos.filter((p: any) => ESTADOS_ABIERTOS.includes(p.estado))
      const saldo = redondear(abiertas.reduce((s: number, p: any) => s + restanteCuota(p, t), 0))
      const vencidas = abiertas.filter((p: any) => p.fecha_vencimiento < hoy)
      const deHoy = abiertas.filter((p: any) => p.fecha_vencimiento === hoy)
      const vencido = redondear(vencidas.reduce((s: number, p: any) => s + restanteCuota(p, t), 0))
      const venceHoy = redondear(deHoy.reduce((s: number, p: any) => s + restanteCuota(p, t), 0))
      const proxima = abiertas.find((p: any) => p.fecha_vencimiento >= hoy)
      const cobrado = redondear(pagos.reduce((s: number, p: any) => s + Number(p.monto_pagado || 0), 0))
      deudaTotal += saldo
      vencidoTotal += vencido
      venceHoyTotal += venceHoy

      return {
        transaccion_id: t.id,
        tipo: t.tipo_transaccion,
        que_es: nombreOperacion(t),
        descripcion: t.descripcion || null,
        numero_factura: t.numero_factura || null,
        estado: t.estado,
        fecha_inicio: t.fecha_inicio,
        frecuencia: t.tipo_pago,
        monto_original: t.monto_original ?? null,
        interes_porcentaje: t.interes_porcentaje ?? 0,
        monto_total: t.monto_total,
        monto_cuota: t.monto_cuota,
        cuotas_totales: t.numero_cuotas,
        cuotas_pagadas: pagos.filter((p: any) => p.estado === 'pagado').length,
        cuotas_pendientes: abiertas.length,
        total_cobrado: cobrado,
        saldo_pendiente: saldo,
        vencido_sin_pagar: vencido,
        vence_hoy: venceHoy,
        cuotas_vencidas: vencidas.slice(0, 12).map((p: any) => ({
          pago_id: p.id,
          cuota: p.numero_cuota,
          vencimiento: p.fecha_vencimiento,
          dias_de_atraso: diasEntre(p.fecha_vencimiento, hoy),
          falta_pagar: restanteCuota(p, t),
          estado: p.estado,
        })),
        proxima_cuota: proxima
          ? { pago_id: proxima.id, cuota: proxima.numero_cuota, vencimiento: proxima.fecha_vencimiento, importe: restanteCuota(proxima, t) }
          : null,
      }
    })

    const telefonoOk = !!telefonoWhatsApp(cliente.telefono)
    return {
      resultado: {
        cliente: {
          id: cliente.id,
          nombre: nombreCompleto(cliente),
          documento: cliente.documento || null,
          telefono: cliente.telefono || null,
          tiene_whatsapp_valido: telefonoOk,
          email: cliente.email || null,
          direccion: cliente.direccion || null,
          observaciones: cliente.observaciones || null,
          ubicacion_mapa:
            cliente.latitud != null && cliente.longitud != null
              ? `https://www.google.com/maps?q=${cliente.latitud},${cliente.longitud}`
              : null,
          cliente_desde: cliente.created_at?.slice(0, 10) || null,
        },
        resumen: {
          deuda_total: redondear(deudaTotal),
          vencido_sin_pagar: redondear(vencidoTotal),
          vence_hoy: redondear(venceHoyTotal),
          para_ponerse_al_dia_hoy: redondear(vencidoTotal + venceHoyTotal),
          operaciones_activas: operaciones.filter((o) => o.saldo_pendiente > 0).length,
          operaciones_totales: operaciones.length,
        },
        operaciones,
      },
    }
  },
}

const verCuotas: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Mirando el plan de cuotas…',
  definicion: {
    name: 'ver_cuotas',
    description: 'Lista cuota por cuota de una venta o préstamo (vencimiento, importe, pagado, estado, fecha y método de pago).',
    input_schema: esquema({ transaccion_id: texto('id de la operación (de ver_cliente).') }, ['transaccion_id']),
  },
  async ejecutar({ transaccion_id }) {
    const { data: t, error } = await supabase
      .from('transacciones')
      .select('*, producto:productos(nombre), cliente:clientes(id, nombre, apellido), pagos(*)')
      .eq('id', transaccion_id)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!t) throw new Error('No encontré esa operación.')
    const hoy = hoyAR()
    const pagos = [...(t.pagos || [])].sort((a: any, b: any) => (a.numero_cuota || 0) - (b.numero_cuota || 0))
    return {
      resultado: {
        cliente: nombreCompleto(uno(t.cliente)),
        operacion: nombreOperacion(t),
        tipo: t.tipo_transaccion,
        monto_total: t.monto_total,
        cuotas: pagos.map((p: any) => ({
          pago_id: p.id,
          cuota: p.numero_cuota,
          vencimiento: p.fecha_vencimiento,
          importe: redondear(importeCuota(p, t)),
          intereses_mora: p.intereses_mora || 0,
          pagado: p.monto_pagado || 0,
          falta: restanteCuota(p, t),
          estado: p.estado,
          atrasada: ESTADOS_ABIERTOS.includes(p.estado) && p.fecha_vencimiento < hoy,
          fecha_pago: p.fecha_pago || null,
          metodo_pago: p.metodo_pago || null,
          observaciones: p.observaciones || null,
          motivo_reprogramacion: p.motivo_reprogramacion || null,
        })),
      },
    }
  },
}

/** Cuotas abiertas con su operación y cliente, entre dos fechas de vencimiento (inclusive). */
async function cuotasAbiertas(desde: string | null, hasta: string) {
  const filas = await todas((d, h) => {
    let q = supabase
      .from('pagos')
      .select(`*, transaccion:transacciones(id, cliente_id, monto_cuota, numero_cuotas, tipo_transaccion, descripcion,
        cliente:clientes(id, nombre, apellido, telefono, direccion), producto:productos(nombre))`)
      .in('estado', ESTADOS_ABIERTOS)
      .lte('fecha_vencimiento', hasta)
      .order('fecha_vencimiento')
      .range(d, h)
    if (desde) q = q.gte('fecha_vencimiento', desde)
    return q
  })
  return filas
    .map((p: any) => {
      const t = uno<any>(p.transaccion)
      return t ? { ...p, transaccion: { ...t, cliente: uno(t.cliente), producto: uno(t.producto) } } : null
    })
    .filter((p: any) => p && p.transaccion.cliente)
}

function agruparPorCliente(cuotas: any[], hoy: string) {
  const grupos = new Map<string, any>()
  for (const p of cuotas) {
    const t = p.transaccion
    const c = t.cliente
    const falta = restanteCuota(p, t)
    if (falta <= 0) continue
    if (!grupos.has(c.id)) {
      grupos.set(c.id, {
        cliente_id: c.id,
        cliente: nombreCompleto(c),
        telefono: c.telefono || null,
        tiene_whatsapp_valido: !!telefonoWhatsApp(c.telefono),
        direccion: c.direccion || null,
        total: 0,
        cuotas: [] as any[],
      })
    }
    const g = grupos.get(c.id)
    g.total = redondear(g.total + falta)
    g.cuotas.push({
      pago_id: p.id,
      transaccion_id: t.id,
      operacion: nombreOperacion(t),
      cuota: `${p.numero_cuota ?? '?'}/${t.numero_cuotas ?? '?'}`,
      vencimiento: p.fecha_vencimiento,
      dias_de_atraso: Math.max(0, diasEntre(p.fecha_vencimiento, hoy)),
      falta_pagar: falta,
      estado: p.estado,
    })
  }
  return [...grupos.values()]
}

const cobrosPorFecha: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Armando la lista de cobros…',
  definicion: {
    name: 'cobros_por_fecha',
    description:
      'Quién tiene que pagar en una fecha o rango de fechas, agrupado por cliente con el total a cobrar y el detalle de cuotas. ' +
      'Para "¿quién paga hoy?", "¿a quién cobro mañana?", "¿qué cobro esta semana?". ' +
      'Con incluir_atrasadas=true suma también las cuotas vencidas antes de "desde" que siguen sin pagar (la ruta real de cobro del día).',
    input_schema: esquema(
      {
        desde: fecha('Primer día.'),
        hasta: fecha('Último día (igual a "desde" para un solo día).'),
        incluir_atrasadas: { type: 'boolean', description: 'Sumar cuotas vencidas antes de "desde" sin pagar.' },
      },
      ['desde', 'hasta', 'incluir_atrasadas']
    ),
  },
  async ejecutar({ desde, hasta, incluir_atrasadas }) {
    if (!esFecha(desde) || !esFecha(hasta)) throw new Error('Fechas inválidas: usá YYYY-MM-DD.')
    const hoy = hoyAR()
    const cuotas = (await cuotasAbiertas(incluir_atrasadas ? null : desde, hasta)).filter(
      (p: any) => restanteCuota(p, p.transaccion) > 0
    )

    // Totales separados igual que el panel de Notificaciones: atrasadas vs. las del rango pedido
    const resumir = (lista: any[]) => ({
      cuotas: lista.length,
      clientes: new Set(lista.map((p: any) => p.transaccion.cliente.id)).size,
      total: redondear(lista.reduce((s: number, p: any) => s + restanteCuota(p, p.transaccion), 0)),
    })
    const delRango = cuotas.filter((p: any) => p.fecha_vencimiento >= desde)
    const atrasadas = cuotas.filter((p: any) => p.fecha_vencimiento < desde)

    const LIMITE = 250
    // De mayor a menor monto: así "los más importantes" quedan primero
    const grupos = agruparPorCliente(cuotas, hoy).sort((a, b) => b.total - a.total)
    // Formato compacto para que entren todos los clientes sin cortar la lista
    const clientes = grupos.slice(0, LIMITE).map((g) => ({
      cliente_id: g.cliente_id,
      cliente: g.cliente,
      telefono: g.telefono,
      direccion: g.direccion,
      total: g.total,
      cuotas: g.cuotas.map(
        (c: any) =>
          `${c.operacion} c${c.cuota} vence ${c.vencimiento} falta ${c.falta_pagar}` +
          (c.dias_de_atraso > 0 ? ` (${c.dias_de_atraso} días de atraso)` : '')
      ),
    }))

    return {
      resultado: {
        rango: { desde, hasta, incluye_atrasadas: !!incluir_atrasadas },
        del_rango: resumir(delRango),
        atrasadas_de_antes: incluir_atrasadas ? resumir(atrasadas) : 'no incluidas',
        total_general: resumir(cuotas),
        aclaracion:
          'Las "cuotas" y los "clientes" son conteos distintos: un cliente puede tener varias cuotas. ' +
          'El panel de Notificaciones de la app muestra CUOTAS ("Vencidas" y "Vencen hoy").',
        clientes,
        nota: grupos.length > LIMITE ? `Se listan ${LIMITE} de ${grupos.length} clientes (los totales de arriba sí son completos).` : undefined,
      },
    }
  },
}

const clientesAtrasados: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Buscando clientes atrasados…',
  definicion: {
    name: 'clientes_atrasados',
    description:
      'Clientes con cuotas vencidas sin pagar (morosos), ordenados de mayor a menor deuda vencida. ' +
      'dias_minimos filtra por atraso (ej: 7 = cuotas con más de 7 días de atraso; 0 = cualquier cuota vencida).',
    input_schema: esquema({ dias_minimos: { type: 'integer', description: 'Atraso mínimo en días (0 = todas las vencidas).' } }, ['dias_minimos']),
  },
  async ejecutar({ dias_minimos }) {
    const hoy = hoyAR()
    const dias = Math.max(0, Number(dias_minimos) || 0)
    // vencidas: fecha < hoy - dias  → fecha <= hoy - dias - 1
    const hasta = sumarDias(hoy, -(dias + 1))
    const cuotas = await cuotasAbiertas(null, hasta)
    const grupos = agruparPorCliente(cuotas, hoy)
      .map((g) => ({
        ...g,
        cuotas_vencidas: g.cuotas.length,
        maximo_atraso_dias: Math.max(...g.cuotas.map((c: any) => c.dias_de_atraso)),
        cuotas: g.cuotas.slice(0, 6),
      }))
      .sort((a, b) => b.total - a.total)
    return {
      resultado: {
        atraso_minimo_dias: dias,
        clientes_atrasados: grupos.length,
        total_vencido: redondear(grupos.reduce((s, g) => s + g.total, 0)),
        clientes: grupos.slice(0, 60),
        nota: grupos.length > 60 ? `Se muestran 60 de ${grupos.length}.` : undefined,
      },
    }
  },
}

const resumenNegocio: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Calculando números del negocio…',
  definicion: {
    name: 'resumen_negocio',
    description:
      'Números del negocio en un período: cuánto se cobró (por método de pago), cuánto se vendió y prestó, ' +
      'más la foto actual: deuda total en la calle, vencido sin cobrar, a cobrar hoy, cantidad de clientes. ' +
      'Para "¿cuánto cobré este mes?", "¿cómo va el negocio?", "¿cuánto me deben en total?".',
    input_schema: esquema({ desde: fecha('Inicio del período.'), hasta: fecha('Fin del período.') }, ['desde', 'hasta']),
  },
  async ejecutar({ desde, hasta }) {
    if (!esFecha(desde) || !esFecha(hasta)) throw new Error('Fechas inválidas: usá YYYY-MM-DD.')
    const hoy = hoyAR()
    const [cobros, operaciones, abiertas, { count: cantidadClientes }] = await Promise.all([
      todas((d, h) =>
        supabase.from('pagos').select('monto_pagado, metodo_pago, fecha_pago').not('fecha_pago', 'is', null)
          .gte('fecha_pago', desde).lte('fecha_pago', hasta).range(d, h)
      ),
      todas((d, h) =>
        supabase.from('transacciones').select('tipo_transaccion, monto_total, monto_original, fecha_inicio')
          .gte('fecha_inicio', desde).lte('fecha_inicio', hasta).range(d, h)
      ),
      todas((d, h) =>
        supabase.from('pagos').select('estado, monto_cuota, intereses_mora, monto_pagado, fecha_vencimiento, transaccion:transacciones(monto_cuota, cliente_id)')
          .in('estado', ESTADOS_ABIERTOS).range(d, h)
      ),
      supabase.from('clientes').select('*', { count: 'exact', head: true }),
    ])

    const porMetodo: Record<string, number> = {}
    let cobrado = 0
    for (const p of cobros as any[]) {
      const m = Number(p.monto_pagado || 0)
      cobrado += m
      const metodo = p.metodo_pago || 'sin especificar'
      porMetodo[metodo] = redondear((porMetodo[metodo] || 0) + m)
    }

    const ventas = (operaciones as any[]).filter((o) => o.tipo_transaccion === 'venta')
    const prestamos = (operaciones as any[]).filter((o) => o.tipo_transaccion === 'prestamo')

    let deuda = 0, vencido = 0, hoyTotal = 0
    const deudores = new Set<string>()
    const atrasados = new Set<string>()
    for (const p of abiertas as any[]) {
      const t = uno<any>(p.transaccion)
      const falta = restanteCuota(p, t)
      if (falta <= 0) continue
      deuda += falta
      if (t?.cliente_id) deudores.add(t.cliente_id)
      if (p.fecha_vencimiento < hoy) { vencido += falta; if (t?.cliente_id) atrasados.add(t.cliente_id) }
      if (p.fecha_vencimiento === hoy) hoyTotal += falta
    }

    return {
      resultado: {
        periodo: { desde, hasta },
        cobrado: { total: redondear(cobrado), cantidad_pagos: cobros.length, por_metodo: porMetodo },
        ventas: {
          cantidad: ventas.length,
          total_financiado: redondear(ventas.reduce((s, v) => s + Number(v.monto_total || 0), 0)),
        },
        prestamos: {
          cantidad: prestamos.length,
          dinero_prestado: redondear(prestamos.reduce((s, v) => s + Number(v.monto_original ?? v.monto_total ?? 0), 0)),
          total_a_devolver: redondear(prestamos.reduce((s, v) => s + Number(v.monto_total || 0), 0)),
        },
        situacion_actual: {
          deuda_total_en_la_calle: redondear(deuda),
          vencido_sin_cobrar: redondear(vencido),
          vence_hoy: redondear(hoyTotal),
          clientes_con_deuda: deudores.size,
          clientes_atrasados: atrasados.size,
          clientes_registrados: cantidadClientes ?? null,
        },
      },
    }
  },
}

const historialPagos: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Buscando pagos registrados…',
  definicion: {
    name: 'historial_pagos',
    description:
      'Pagos ya cobrados (con fecha de pago) en un rango de fechas, opcionalmente de un solo cliente. ' +
      'Para "¿cuándo pagó X por última vez?", "¿qué me pagaron ayer?". Devuelve hasta 100, del más reciente al más viejo.',
    input_schema: esquema(
      {
        desde: fecha('Desde qué fecha de pago.'),
        hasta: fecha('Hasta qué fecha de pago.'),
        cliente_id: texto('Opcional: id del cliente para ver solo sus pagos.'),
      },
      ['desde', 'hasta']
    ),
  },
  async ejecutar({ desde, hasta, cliente_id }) {
    if (!esFecha(desde) || !esFecha(hasta)) throw new Error('Fechas inválidas: usá YYYY-MM-DD.')
    let transaccionIds: string[] | null = null
    if (cliente_id) {
      const { data } = await supabase.from('transacciones').select('id').eq('cliente_id', cliente_id)
      transaccionIds = (data || []).map((t: any) => t.id)
      if (transaccionIds.length === 0) return { resultado: { cantidad: 0, total: 0, pagos: [] } }
    }
    let q = supabase
      .from('pagos')
      .select('id, numero_cuota, monto_pagado, fecha_pago, metodo_pago, estado, numero_recibo, observaciones, transaccion:transacciones(id, tipo_transaccion, numero_cuotas, descripcion, cliente:clientes(id, nombre, apellido), producto:productos(nombre))')
      .not('fecha_pago', 'is', null)
      .gte('fecha_pago', desde)
      .lte('fecha_pago', hasta)
      .order('fecha_pago', { ascending: false })
      .limit(100)
    if (transaccionIds) q = q.in('transaccion_id', transaccionIds.slice(0, 200))
    const { data, error } = await q
    if (error) throw new Error(error.message)
    const pagos = (data || []).map((p: any) => {
      const t = uno<any>(p.transaccion)
      return {
        fecha_pago: p.fecha_pago,
        cliente: nombreCompleto(uno(t?.cliente)),
        operacion: nombreOperacion(t),
        cuota: `${p.numero_cuota ?? '?'}/${t?.numero_cuotas ?? '?'}`,
        monto: p.monto_pagado,
        metodo: p.metodo_pago || null,
        estado: p.estado,
        recibo: p.numero_recibo || null,
        observaciones: p.observaciones || null,
      }
    })
    return {
      resultado: {
        cantidad: pagos.length,
        total: redondear(pagos.reduce((s, p) => s + Number(p.monto || 0), 0)),
        pagos,
      },
    }
  },
}

const listarProductos: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Mirando el catálogo…',
  definicion: {
    name: 'listar_productos',
    description: 'Catálogo de productos con precio y stock. Con "texto" filtra por nombre/descripción; vacío trae todos.',
    input_schema: esquema({ texto: texto('Filtro opcional, ej: "heladera". Vacío = todos.') }, ['texto']),
  },
  async ejecutar({ texto }) {
    const productos = await todas((d, h) =>
      supabase.from('productos').select('id, nombre, descripcion, precio, tipo, stock').order('nombre').range(d, h)
    )
    const palabras = normalizar(String(texto || '')).split(/\s+/).filter(Boolean)
    const filtrados = productos.filter((p: any) => {
      const pajar = normalizar(`${p.nombre || ''} ${p.descripcion || ''} ${p.tipo || ''}`)
      return palabras.every((w) => pajar.includes(w))
    })
    return {
      resultado: {
        cantidad: filtrados.length,
        productos: filtrados.slice(0, 80),
        nota: filtrados.length > 80 ? `Se muestran 80 de ${filtrados.length}.` : undefined,
      },
    }
  },
}

const leerNotas: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Leyendo tus notas…',
  definicion: {
    name: 'leer_notas',
    description: 'Lee el bloc de "Mis notas" personal de la pantalla de Inicio.',
    input_schema: esquema({}),
  },
  async ejecutar() {
    const { data, error } = await supabase.from('notas_personales').select('contenido, actualizado').eq('id', 1).maybeSingle()
    if (error) throw new Error(error.message)
    return { resultado: { contenido: data?.contenido || '', actualizado: data?.actualizado || null } }
  },
}

const prepararWhatsapp: HerramientaConsulta = {
  tipo: 'consulta',
  estado: 'Preparando WhatsApp…',
  definicion: {
    name: 'preparar_whatsapp',
    description:
      'Prepara uno o varios mensajes de WhatsApp: en el chat aparece un botón por cliente que abre WhatsApp con el mensaje escrito, ' +
      'listo para que la persona lo envíe. No manda nada solo. Escribí mensajes cordiales, cortos, en español rioplatense, ' +
      'con los montos y fechas reales (de ver_cliente o cobros_por_fecha). Máximo 30 por vez. ' +
      'Si el mensaje está vacío, abre el chat sin texto.',
    input_schema: esquema(
      {
        destinatarios: {
          type: 'array',
          description: 'A quién y qué mensaje.',
          items: esquema(
            { cliente_id: texto('id del cliente.'), mensaje: texto('Texto del mensaje (puede ser vacío).') },
            ['cliente_id', 'mensaje']
          ),
        },
      },
      ['destinatarios']
    ),
  },
  async ejecutar({ destinatarios }) {
    const lista = (Array.isArray(destinatarios) ? destinatarios : []).slice(0, 30)
    if (lista.length === 0) throw new Error('No hay destinatarios.')
    const ids = [...new Set(lista.map((d: any) => d.cliente_id))]
    const { data: clientes, error } = await supabase.from('clientes').select('id, nombre, apellido, telefono').in('id', ids)
    if (error) throw new Error(error.message)
    const porId = new Map((clientes || []).map((c: any) => [c.id, c]))

    const enlaces: { cliente: string; telefono: string; enlace: string; mensaje: string }[] = []
    const sinTelefono: string[] = []
    for (const d of lista) {
      const c = porId.get(d.cliente_id)
      if (!c) { sinTelefono.push(`(id desconocido ${d.cliente_id})`); continue }
      const enlace = enlaceWhatsApp(c.telefono, d.mensaje || undefined)
      if (!enlace) { sinTelefono.push(nombreCompleto(c)); continue }
      enlaces.push({ cliente: nombreCompleto(c), telefono: c.telefono, enlace, mensaje: d.mensaje || '' })
    }
    return {
      resultado: {
        botones_mostrados: enlaces.length,
        clientes: enlaces.map((e) => e.cliente),
        sin_telefono_valido: sinTelefono,
        aclaracion: 'La persona tiene que tocar cada botón para abrir WhatsApp y enviar.',
      },
      evento: enlaces.length ? { tipo: 'whatsapp', enlaces } : undefined,
    }
  },
}

// ─── CAMBIOS (requieren confirmación) ────────────────────────────────────────────

const CAMPOS_CLIENTE = ['nombre', 'apellido', 'documento', 'telefono', 'direccion', 'email', 'observaciones'] as const
const ETIQUETAS: Record<string, string> = {
  nombre: 'Nombre', apellido: 'Apellido', documento: 'DNI', telefono: 'Teléfono',
  direccion: 'Dirección', email: 'Email', observaciones: 'Observaciones',
}

function limpiarCamposCliente(entrada: any) {
  const datos: Record<string, string | null> = {}
  for (const campo of CAMPOS_CLIENTE) {
    if (entrada[campo] === undefined || entrada[campo] === null) continue
    const valor = String(entrada[campo]).trim()
    datos[campo] = valor === '' && campo !== 'nombre' && campo !== 'apellido' && campo !== 'documento' ? null : valor
  }
  if (datos.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(datos.email)) throw new Error('El email no es válido.')
  return datos
}

async function documentoRepetido(documento: string, excepto?: string) {
  let q = supabase.from('clientes').select('id, nombre, apellido').eq('documento', documento).limit(1)
  if (excepto) q = q.neq('id', excepto)
  const { data } = await q
  return data && data[0] ? nombreCompleto(data[0]) : null
}

const crearCliente: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando el alta del cliente…',
  definicion: {
    name: 'crear_cliente',
    description:
      'Propone dar de alta un cliente nuevo (la persona confirma con un botón). Nombre, apellido y DNI son obligatorios en la app: ' +
      'si faltan, pedilos antes. Buscá primero con buscar_clientes para no duplicar.',
    input_schema: esquema(
      {
        nombre: texto('Nombre.'),
        apellido: texto('Apellido.'),
        documento: texto('DNI.'),
        telefono: texto('Teléfono (opcional).'),
        direccion: texto('Dirección (opcional).'),
        email: texto('Email (opcional).'),
        observaciones: texto('Observaciones (opcional).'),
      },
      ['nombre', 'apellido', 'documento']
    ),
  },
  async preparar(entrada) {
    const datos = limpiarCamposCliente(entrada)
    if (!datos.nombre || !datos.apellido || !datos.documento) throw new Error('Faltan nombre, apellido o DNI.')
    const repetido = await documentoRepetido(datos.documento)
    if (repetido) throw new Error(`Ya existe un cliente con ese DNI: ${repetido}.`)
    return {
      titulo: `Crear cliente: ${datos.nombre} ${datos.apellido}`,
      detalles: Object.entries(datos).filter(([, v]) => v).map(([k, v]) => `${ETIQUETAS[k]}: ${v}`),
    }
  },
  async ejecutar(entrada) {
    const datos = limpiarCamposCliente(entrada)
    const { data, error } = await supabase.from('clientes').insert(datos).select('id').single()
    if (error) throw new Error(error.message.includes('duplicate') ? 'Ya existe un cliente con ese documento.' : error.message)
    return { mensaje: `Cliente ${datos.nombre} ${datos.apellido} creado.`, datos: { cliente_id: data.id } }
  },
}

const modificarCliente: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando los cambios del cliente…',
  definicion: {
    name: 'modificar_cliente',
    description:
      'Propone modificar datos de un cliente existente (la persona confirma con un botón). Mandá solo los campos que cambian. ' +
      'Para borrar un dato opcional mandalo como texto vacío.',
    input_schema: esquema(
      {
        cliente_id: texto('id del cliente.'),
        nombre: texto('Nuevo nombre.'),
        apellido: texto('Nuevo apellido.'),
        documento: texto('Nuevo DNI.'),
        telefono: texto('Nuevo teléfono.'),
        direccion: texto('Nueva dirección.'),
        email: texto('Nuevo email.'),
        observaciones: texto('Nuevas observaciones (reemplaza las anteriores).'),
      },
      ['cliente_id']
    ),
  },
  async preparar(entrada) {
    const actual = await obtenerCliente(entrada.cliente_id)
    const datos = limpiarCamposCliente(entrada)
    for (const campo of ['nombre', 'apellido', 'documento']) {
      if (campo in datos && !datos[campo]) throw new Error(`El ${ETIQUETAS[campo].toLowerCase()} no puede quedar vacío.`)
    }
    const cambios = Object.entries(datos).filter(([k, v]) => (actual[k] ?? null) !== v)
    if (cambios.length === 0) throw new Error('No hay ningún cambio respecto de los datos actuales.')
    if (datos.documento && datos.documento !== actual.documento) {
      const repetido = await documentoRepetido(datos.documento, actual.id)
      if (repetido) throw new Error(`Ese DNI ya lo tiene otro cliente: ${repetido}.`)
    }
    return {
      titulo: `Modificar cliente: ${nombreCompleto(actual)}`,
      detalles: cambios.map(([k, v]) => `${ETIQUETAS[k]}: ${actual[k] || '(vacío)'} → ${v || '(vacío)'}`),
    }
  },
  async ejecutar(entrada) {
    const datos = limpiarCamposCliente(entrada)
    const { error } = await supabase.from('clientes').update(datos).eq('id', entrada.cliente_id)
    if (error) throw new Error(error.message)
    return { mensaje: 'Cliente actualizado.' }
  },
}

/** Calcula todo lo de una venta/préstamo nueva igual que el formulario de la app. */
async function calcularOperacion(e: any) {
  const cliente = await obtenerCliente(e.cliente_id)
  if (e.tipo !== 'venta' && e.tipo !== 'prestamo') throw new Error('El tipo tiene que ser venta o préstamo.')
  if (!['semanal', 'quincenal', 'mensual'].includes(e.frecuencia)) throw new Error('Frecuencia inválida (semanal, quincenal o mensual).')
  const cuotas = Math.floor(Number(e.cantidad_cuotas))
  if (!cuotas || cuotas < 1 || cuotas > 200) throw new Error('Cantidad de cuotas inválida.')
  const fechaInicio = e.fecha_primera_cuota || hoyAR()
  if (!esFecha(fechaInicio)) throw new Error('Fecha de la primera cuota inválida.')

  let producto: any = null
  if (e.tipo === 'venta') {
    if (!e.producto_id) throw new Error('Para una venta hace falta el producto (buscalo con listar_productos).')
    const { data } = await supabase.from('productos').select('id, nombre, precio, stock').eq('id', e.producto_id).maybeSingle()
    if (!data) throw new Error('No encontré ese producto.')
    producto = data
  }
  const montoBase = Number(e.monto ?? (producto ? producto.precio : NaN))
  if (!montoBase || montoBase <= 0) throw new Error('Falta un monto válido.')
  const interes = Math.max(0, Number(e.interes_porcentaje) || 0)
  const total = montoBase + montoBase * (interes / 100)
  const montoCuota = total / cuotas
  const fechas = fechasDeCuotas(fechaInicio, e.frecuencia, cuotas)
  return { cliente, producto, montoBase, interes, total, montoCuota, cuotas, fechaInicio, fechas }
}

const crearOperacion: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Armando la venta…',
  definicion: {
    name: 'crear_operacion',
    description:
      'Propone registrar una VENTA de producto o un PRÉSTAMO de dinero en cuotas para un cliente (la persona confirma con un botón). ' +
      'Calcula interés, valor de cuota y fechas igual que el formulario de la app. ' +
      'Si falta algún dato clave (producto, monto, cuotas, frecuencia) preguntalo antes; no lo inventes. ' +
      'En una venta, si no se dice el monto se usa el precio del producto.',
    input_schema: esquema(
      {
        cliente_id: texto('id del cliente.'),
        tipo: { type: 'string', enum: ['venta', 'prestamo'], description: 'venta de producto o préstamo de dinero.' },
        producto_id: texto('id del producto (solo ventas; de listar_productos).'),
        monto: numero('Precio de venta o monto prestado, SIN interés. En ventas, si se omite se usa el precio del producto.'),
        interes_porcentaje: numero('Interés en % que se suma al monto (0 si no tiene).'),
        frecuencia: { type: 'string', enum: ['semanal', 'quincenal', 'mensual'], description: 'Cada cuánto se paga.' },
        cantidad_cuotas: { type: 'integer', description: 'Cantidad de cuotas.' },
        fecha_primera_cuota: fecha('Vencimiento de la primera cuota (si se omite, hoy).'),
        descripcion: texto('Descripción opcional de la operación.'),
      },
      ['cliente_id', 'tipo', 'frecuencia', 'cantidad_cuotas']
    ),
  },
  async preparar(e) {
    const c = await calcularOperacion(e)
    const detalles = [
      `Cliente: ${nombreCompleto(c.cliente)}`,
      c.producto ? `Producto: ${c.producto.nombre}` : 'Préstamo de dinero',
      `${e.tipo === 'venta' ? 'Precio' : 'Monto prestado'}: ${pesos(c.montoBase)}`,
      `Interés: ${c.interes}%  →  Total a cobrar: ${pesos(c.total)}`,
      `${c.cuotas} cuotas ${e.frecuencia}es de ${pesos(c.montoCuota)}`, // semanales / quincenales / mensuales
      `Primera cuota: ${fechaLinda(c.fechas[0])} · Última: ${fechaLinda(c.fechas[c.fechas.length - 1])}`,
    ]
    if (e.descripcion) detalles.push(`Descripción: ${e.descripcion}`)
    if (c.producto && Number(c.producto.stock) <= 0) detalles.push('⚠️ El producto figura sin stock.')
    return { titulo: e.tipo === 'venta' ? 'Registrar venta' : 'Registrar préstamo', detalles }
  },
  async ejecutar(e) {
    const c = await calcularOperacion(e)
    const { data: trans, error } = await supabase
      .from('transacciones')
      .insert({
        cliente_id: c.cliente.id,
        producto_id: e.tipo === 'venta' ? c.producto.id : null,
        tipo_transaccion: e.tipo,
        monto_original: c.montoBase,
        monto_total: c.total,
        interes_porcentaje: c.interes,
        tipo_pago: e.frecuencia,
        numero_cuotas: c.cuotas,
        monto_cuota: c.montoCuota,
        descripcion: e.descripcion || null,
        fecha_inicio: c.fechaInicio,
        estado: 'activo',
      })
      .select()
      .single()
    if (error) throw new Error(error.message)

    const pagos = c.fechas.map((f, i) => ({
      transaccion_id: trans.id,
      numero_cuota: i + 1,
      monto_cuota: c.montoCuota,
      monto_pagado: 0,
      fecha_pago: null,
      fecha_vencimiento: f,
      estado: 'pendiente',
    }))
    const { error: errPagos } = await supabase.from('pagos').insert(pagos)
    if (errPagos) {
      // Que no quede una operación sin cuotas
      await supabase.from('transacciones').delete().eq('id', trans.id)
      throw new Error('No se pudieron crear las cuotas: ' + errPagos.message)
    }
    return {
      mensaje: `${e.tipo === 'venta' ? 'Venta' : 'Préstamo'} registrado: ${c.cuotas} cuotas de ${pesos(c.montoCuota)}.`,
      datos: { transaccion_id: trans.id, numero_factura: trans.numero_factura ?? null },
    }
  },
}

const METODOS = ['efectivo', 'transferencia', 'cheque', 'tarjeta']

/** Reparte un pago entre las cuotas abiertas, de la más vieja a la más nueva. */
async function repartirPago(e: any) {
  const monto = redondear(Number(e.monto))
  if (!monto || monto <= 0) throw new Error('Monto inválido.')
  if (!METODOS.includes(e.metodo_pago)) throw new Error('Método de pago inválido.')
  const fechaPago = e.fecha_pago || hoyAR()
  if (!esFecha(fechaPago)) throw new Error('Fecha de pago inválida.')

  const { data: t, error } = await supabase
    .from('transacciones')
    .select('*, producto:productos(nombre), cliente:clientes(id, nombre, apellido), pagos(*)')
    .eq('id', e.transaccion_id)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!t) throw new Error('No encontré esa operación.')

  let abiertas = [...(t.pagos || [])]
    .filter((p: any) => restanteCuota(p, t) > 0)
    .sort((a: any, b: any) => (a.numero_cuota || 0) - (b.numero_cuota || 0))
  if (e.desde_cuota) abiertas = abiertas.filter((p: any) => (p.numero_cuota || 0) >= Number(e.desde_cuota))
  if (abiertas.length === 0) throw new Error('Esa operación no tiene cuotas pendientes.')

  let queda = monto
  const aplicaciones: { pago: any; aplica: number; nuevoPagado: number; nuevoEstado: 'pagado' | 'parcial' }[] = []
  for (const p of abiertas) {
    if (queda <= 0) break
    const falta = restanteCuota(p, t)
    const aplica = Math.min(falta, queda)
    queda = redondear(queda - aplica)
    const completa = aplica >= falta - 0.005
    aplicaciones.push({
      pago: p,
      aplica: redondear(aplica),
      nuevoPagado: completa ? redondear(importeCuota(p, t)) : redondear(Number(p.monto_pagado || 0) + aplica),
      nuevoEstado: completa ? 'pagado' : 'parcial',
    })
  }
  return { t, monto, fechaPago, aplicaciones, sobrante: queda }
}

const registrarPago: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando el cobro…',
  definicion: {
    name: 'registrar_pago',
    description:
      'Propone registrar un cobro en una venta o préstamo (la persona confirma con un botón). El monto se aplica a las cuotas pendientes ' +
      'de la más vieja a la más nueva (o desde la cuota indicada); si alcanza para varias, las cancela todas. ' +
      'Si el cliente tiene varias operaciones y no está claro a cuál va, preguntá.',
    input_schema: esquema(
      {
        transaccion_id: texto('id de la operación (de ver_cliente).'),
        monto: numero('Monto cobrado.'),
        metodo_pago: { type: 'string', enum: METODOS, description: 'Cómo pagó (por defecto efectivo).' },
        fecha_pago: fecha('Fecha del cobro (si se omite, hoy).'),
        desde_cuota: { type: 'integer', description: 'Opcional: número de cuota desde la cual aplicar.' },
        observaciones: texto('Opcional.'),
      },
      ['transaccion_id', 'monto', 'metodo_pago']
    ),
  },
  async preparar(e) {
    const r = await repartirPago(e)
    const detalles = [
      `Cliente: ${nombreCompleto(uno(r.t.cliente))}`,
      `Operación: ${nombreOperacion(r.t)}`,
      `Cobro: ${pesos(r.monto)} en ${e.metodo_pago} · ${fechaLinda(r.fechaPago)}`,
      ...r.aplicaciones.map(
        (a) => `Cuota ${a.pago.numero_cuota} (vence ${fechaLinda(a.pago.fecha_vencimiento)}): ${pesos(a.aplica)} → ${a.nuevoEstado === 'pagado' ? 'queda PAGADA' : 'queda parcial'}`
      ),
    ]
    if (r.sobrante > 0) detalles.push(`⚠️ Sobran ${pesos(r.sobrante)}: la operación no tiene más cuotas pendientes. Ese sobrante no se registra.`)
    return { titulo: 'Registrar cobro', detalles }
  },
  async ejecutar(e) {
    const r = await repartirPago(e)
    const recibo = `REC-${Date.now()}`
    for (const a of r.aplicaciones) {
      const { error } = await supabase
        .from('pagos')
        .update({
          estado: a.nuevoEstado,
          monto_pagado: a.nuevoPagado,
          fecha_pago: r.fechaPago,
          metodo_pago: e.metodo_pago,
          observaciones: e.observaciones || a.pago.observaciones || null,
          numero_recibo: recibo,
        })
        .eq('id', a.pago.id)
      if (error) throw new Error(`Error en la cuota ${a.pago.numero_cuota}: ${error.message}`)
    }
    await sincronizarEstadoTransaccion(r.t.id)
    return {
      mensaje: `Cobro de ${pesos(r.monto - r.sobrante)} registrado (recibo ${recibo}).`,
      datos: { recibo, cuotas_afectadas: r.aplicaciones.map((a) => a.pago.numero_cuota) },
    }
  },
}

const reprogramarCuota: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando la reprogramación…',
  definicion: {
    name: 'reprogramar_cuota',
    description:
      'Propone cambiar la fecha de vencimiento de una cuota impaga, opcionalmente sumando intereses por mora (igual que "Reprogramar" en la app). ' +
      'La persona confirma con un botón.',
    input_schema: esquema(
      {
        pago_id: texto('id de la cuota (pago_id de ver_cliente o ver_cuotas).'),
        nueva_fecha: fecha('Nuevo vencimiento.'),
        intereses_mora: numero('Interés por mora en pesos a sumar (0 si no).'),
        motivo: texto('Motivo (opcional).'),
      },
      ['pago_id', 'nueva_fecha', 'intereses_mora']
    ),
  },
  async preparar(e) {
    if (!esFecha(e.nueva_fecha)) throw new Error('Fecha inválida.')
    const { data: p } = await supabase
      .from('pagos')
      .select('*, transaccion:transacciones(monto_cuota, numero_cuotas, tipo_transaccion, descripcion, cliente:clientes(nombre, apellido), producto:productos(nombre))')
      .eq('id', e.pago_id)
      .maybeSingle()
    if (!p) throw new Error('No encontré esa cuota.')
    if (!ESTADOS_ABIERTOS.includes(p.estado)) throw new Error('Esa cuota ya está pagada.')
    const t = uno<any>(p.transaccion)
    const mora = Math.max(0, Number(e.intereses_mora) || 0)
    const detalles = [
      `Cliente: ${nombreCompleto(uno(t?.cliente))}`,
      `${nombreOperacion(t)} · cuota ${p.numero_cuota}/${t?.numero_cuotas}`,
      `Vencimiento: ${fechaLinda(p.fecha_vencimiento)} → ${fechaLinda(e.nueva_fecha)}`,
    ]
    if (mora > 0) detalles.push(`Interés por mora: +${pesos(mora)} (cuota pasa a ${pesos(importeCuota(p, t) + mora)})`)
    if (e.motivo) detalles.push(`Motivo: ${e.motivo}`)
    return { titulo: 'Reprogramar cuota', detalles }
  },
  async ejecutar(e) {
    const { data: p } = await supabase.from('pagos').select('intereses_mora').eq('id', e.pago_id).maybeSingle()
    if (!p) throw new Error('No encontré esa cuota.')
    const { error } = await supabase
      .from('pagos')
      .update({
        fecha_vencimiento: e.nueva_fecha,
        intereses_mora: Number(p.intereses_mora || 0) + Math.max(0, Number(e.intereses_mora) || 0),
        fecha_reprogramacion: hoyAR(),
        motivo_reprogramacion: e.motivo || null,
        estado: 'reprogramado',
      })
      .eq('id', e.pago_id)
    if (error) throw new Error(error.message)
    return { mensaje: `Cuota reprogramada al ${fechaLinda(e.nueva_fecha)}.` }
  },
}

const crearProducto: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando el producto…',
  definicion: {
    name: 'crear_producto',
    description: 'Propone agregar un producto al catálogo (la persona confirma con un botón).',
    input_schema: esquema(
      {
        nombre: texto('Nombre del producto.'),
        precio: numero('Precio.'),
        stock: { type: 'integer', description: 'Unidades en stock (0 si no se sabe).' },
        descripcion: texto('Descripción (opcional).'),
      },
      ['nombre', 'precio', 'stock']
    ),
  },
  async preparar(e) {
    if (!String(e.nombre || '').trim()) throw new Error('Falta el nombre.')
    if (!(Number(e.precio) > 0)) throw new Error('Precio inválido.')
    const detalles = [`Nombre: ${e.nombre}`, `Precio: ${pesos(Number(e.precio))}`, `Stock: ${Number(e.stock) || 0}`]
    if (e.descripcion) detalles.push(`Descripción: ${e.descripcion}`)
    return { titulo: 'Agregar producto', detalles }
  },
  async ejecutar(e) {
    const { data, error } = await supabase
      .from('productos')
      .insert({
        nombre: String(e.nombre).trim(),
        descripcion: e.descripcion || '',
        precio: Number(e.precio),
        tipo: 'electrodomestico',
        stock: Math.max(0, Math.floor(Number(e.stock) || 0)),
      })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    return { mensaje: `Producto ${e.nombre} agregado.`, datos: { producto_id: data.id } }
  },
}

const modificarProducto: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando cambios del producto…',
  definicion: {
    name: 'modificar_producto',
    description: 'Propone cambiar nombre, precio, stock o descripción de un producto (la persona confirma con un botón). Mandá solo lo que cambia.',
    input_schema: esquema(
      {
        producto_id: texto('id del producto (de listar_productos).'),
        nombre: texto('Nuevo nombre.'),
        precio: numero('Nuevo precio.'),
        stock: { type: 'integer', description: 'Nuevo stock.' },
        descripcion: texto('Nueva descripción.'),
      },
      ['producto_id']
    ),
  },
  async preparar(e) {
    const { data: actual } = await supabase.from('productos').select('*').eq('id', e.producto_id).maybeSingle()
    if (!actual) throw new Error('No encontré ese producto.')
    const detalles: string[] = []
    if (e.nombre !== undefined && e.nombre !== actual.nombre) detalles.push(`Nombre: ${actual.nombre} → ${e.nombre}`)
    if (e.precio !== undefined) {
      if (!(Number(e.precio) > 0)) throw new Error('Precio inválido.')
      if (Number(e.precio) !== Number(actual.precio)) detalles.push(`Precio: ${pesos(actual.precio)} → ${pesos(Number(e.precio))}`)
    }
    if (e.stock !== undefined && Number(e.stock) !== Number(actual.stock)) detalles.push(`Stock: ${actual.stock} → ${e.stock}`)
    if (e.descripcion !== undefined && e.descripcion !== actual.descripcion) detalles.push(`Descripción: ${e.descripcion || '(vacía)'}`)
    if (detalles.length === 0) throw new Error('No hay ningún cambio.')
    return { titulo: `Modificar producto: ${actual.nombre}`, detalles }
  },
  async ejecutar(e) {
    const datos: Record<string, unknown> = {}
    if (e.nombre !== undefined) datos.nombre = String(e.nombre).trim()
    if (e.precio !== undefined) datos.precio = Number(e.precio)
    if (e.stock !== undefined) datos.stock = Math.max(0, Math.floor(Number(e.stock) || 0))
    if (e.descripcion !== undefined) datos.descripcion = e.descripcion
    const { error } = await supabase.from('productos').update(datos).eq('id', e.producto_id)
    if (error) throw new Error(error.message)
    return { mensaje: 'Producto actualizado.' }
  },
}

const agregarNota: HerramientaCambio = {
  tipo: 'cambio',
  estado: 'Preparando la nota…',
  definicion: {
    name: 'agregar_nota',
    description: 'Propone agregar un renglón al final de "Mis notas" (bloc personal del Inicio). Para recordatorios tipo "anotame que…".',
    input_schema: esquema({ texto: texto('Lo que hay que anotar.') }, ['texto']),
  },
  async preparar(e) {
    if (!String(e.texto || '').trim()) throw new Error('La nota está vacía.')
    return { titulo: 'Agregar a Mis notas', detalles: [`• ${String(e.texto).trim()}`] }
  },
  async ejecutar(e) {
    const { data } = await supabase.from('notas_personales').select('contenido').eq('id', 1).maybeSingle()
    const anterior = data?.contenido || ''
    const renglon = `• ${String(e.texto).trim()} (${fechaLinda(hoyAR())})`
    const contenido = anterior.trim() ? `${anterior.replace(/\s+$/, '')}\n${renglon}` : renglon
    const { error } = await supabase
      .from('notas_personales')
      .upsert({ id: 1, contenido, actualizado: new Date().toISOString() })
    if (error) throw new Error(error.message)
    return { mensaje: 'Nota agregada.' }
  },
}

// ─── Registro ────────────────────────────────────────────────────────────────────

const LISTA: Herramienta[] = [
  buscarClientes,
  verCliente,
  verCuotas,
  cobrosPorFecha,
  clientesAtrasados,
  resumenNegocio,
  historialPagos,
  listarProductos,
  leerNotas,
  prepararWhatsapp,
  crearCliente,
  modificarCliente,
  crearOperacion,
  registrarPago,
  reprogramarCuota,
  crearProducto,
  modificarProducto,
  agregarNota,
]

export const HERRAMIENTAS = new Map(LISTA.map((h) => [h.definicion.name, h]))
export const DEFINICIONES: Anthropic.Beta.BetaTool[] = LISTA.map((h) => h.definicion)

export type { Herramienta, HerramientaCambio }
