// Ejecuta un cambio que el asistente propuso y la persona confirmó con el botón.
// Vuelve a validar todo (preparar) antes de guardar, por si los datos cambiaron.

import { HERRAMIENTAS } from '@/app/lib/asistente/herramientas'
import { mismoOrigen } from '@/app/lib/asistente/seguridad'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  if (!mismoOrigen(req)) return Response.json({ ok: false, mensaje: 'No autorizado' }, { status: 403 })

  let herramientaNombre: string, entrada: Record<string, unknown>
  try {
    const cuerpo = await req.json()
    herramientaNombre = cuerpo?.herramienta
    entrada = cuerpo?.entrada
    if (typeof herramientaNombre !== 'string' || !entrada || typeof entrada !== 'object') throw new Error()
  } catch {
    return Response.json({ ok: false, mensaje: 'Pedido inválido' }, { status: 400 })
  }

  const herramienta = HERRAMIENTAS.get(herramientaNombre)
  if (!herramienta || herramienta.tipo !== 'cambio') {
    return Response.json({ ok: false, mensaje: 'Acción desconocida' }, { status: 400 })
  }

  try {
    await herramienta.preparar(entrada)
    const { mensaje, datos } = await herramienta.ejecutar(entrada)
    return Response.json({ ok: true, mensaje, datos })
  } catch (error) {
    const mensaje = error instanceof Error ? error.message : 'Error desconocido'
    return Response.json({ ok: false, mensaje }, { status: 422 })
  }
}
