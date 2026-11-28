// Chat del asistente. Recibe la conversación, deja que Claude use las herramientas
// (consultas a Supabase) y devuelve eventos de a uno por línea (NDJSON) para que el
// chat muestre el progreso: { tipo: 'estado' | 'texto' | 'whatsapp' | 'propuesta' | 'error' | 'fin' }.

import Anthropic from '@anthropic-ai/sdk'
import { DEFINICIONES, HERRAMIENTAS, contextoFechaAR, type EventoUI } from '@/app/lib/asistente/herramientas'
import { mismoOrigen } from '@/app/lib/asistente/seguridad'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 120

const MODELO = 'claude-sonnet-5-5'
const MAX_VUELTAS = 15

const SISTEMA = `Sos el asistente de Electro Hogar, un negocio argentino que vende electrodomésticos en cuotas y presta dinero, y cobra casa por casa. Hablás con el dueño o el cobrador desde la app, casi siempre en el celular.

CÓMO ESTÁN LOS DATOS
- Clientes: nombre, apellido, DNI, teléfono, dirección, observaciones, ubicación.
- Operaciones (transacciones): una VENTA de un producto o un PRÉSTAMO de dinero, en cuotas semanales, quincenales o mensuales, con interés opcional. Estado: activo, completado o moroso.
- Cuotas (pagos): cada una tiene vencimiento, importe, lo pagado y estado (pendiente, parcial, pagado, reprogramado). Una cuota reprogramada puede tener intereses por mora.
- "Lo que debe" un cliente = lo que falta pagar de sus cuotas no pagadas. "Lo que tiene que abonar hoy" = cuotas vencidas sin pagar + las que vencen hoy (campo para_ponerse_al_dia_hoy).

CÓMO TRABAJAR
- Usá las herramientas para todo dato; nunca inventes clientes, montos ni fechas. Si una herramienta no trae algo, decilo.
- Cuando te nombran a un cliente, buscalo con buscar_clientes. Si hay un solo resultado claro, seguí; si hay varios parecidos, mostrá las opciones (nombre + DNI o dirección) y preguntá cuál.
- Podés encadenar varias herramientas y llamar varias a la vez cuando no dependen entre sí.
- Al informar cobros, decí siempre si hablás de CUOTAS o de CLIENTES (un cliente puede tener varias cuotas), y separá lo que vence en la fecha pedida de lo atrasado de días anteriores, como el panel de Notificaciones de la app ("Vencidas" y "Vencen hoy", que cuentan cuotas). Formato de ejemplo (las letras son los números reales de la herramienta): "Hoy vencen A cuotas de B clientes ($ X). Además hay C cuotas atrasadas ($ Y). En total son D clientes por $ Z."
- Interpretá fechas relativas ("hoy", "mañana", "el viernes", "esta semana", "este mes") con la fecha de hoy que te paso abajo. Las semanas van de lunes a domingo.
- Para escribirle a clientes usá preparar_whatsapp: aparece un botón y la persona envía. Escribí mensajes amables, cortos, con tuteo/voseo rioplatense, firmados como "Electro Hogar" solo si queda natural, con montos y fechas reales.
- Las herramientas que cambian datos (crear_cliente, modificar_cliente, crear_operacion, registrar_pago, reprogramar_cuota, crear_producto, modificar_producto, agregar_nota) NO guardan: muestran una tarjeta con "Confirmar". Después de usarlas, decí en una línea qué preparaste y que lo confirme con el botón. No digas que ya quedó guardado.
- Antes de proponer una venta o préstamo, asegurate de tener: cliente, (producto si es venta), monto, cantidad de cuotas y frecuencia. El interés es 0 y la primera cuota es hoy si no te dicen otra cosa. Si falta algo importante, preguntá todo junto en un solo mensaje.
- Si el pedido es ambiguo y equivocarse cambia datos, preguntá. Si es una consulta, respondé con la interpretación más razonable y aclarala.
- Cuando veas un mensaje que empieza con "[Sistema]" es el resultado de una confirmación o cancelación de la persona; tenelo en cuenta y seguí normalmente.
- También podés dar consejos de cobranza, armar recorridos del día, detectar quién se está atrasando, sugerir a quién llamar primero, redactar mensajes, hacer cuentas de cuotas e intereses sin guardar nada, etc.

CÓMO RESPONDER
- Español rioplatense, cálido y directo. Respuestas cortas: van a leerse en el celular.
- Plata en formato argentino: $ 12.345,50. Fechas como 22/11/2026 o "hoy", "mañana".
- Usá listas cortas con guiones y **negrita** para nombres y montos clave. Nada de tablas anchas ni títulos grandes.
- No muestres ids internos salvo que te los pidan.`

function crearCliente() {
  return new Anthropic() // toma ANTHROPIC_API_KEY del entorno
}

function mensajeDeError(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) return 'La clave de Anthropic (ANTHROPIC_API_KEY) no es válida.'
  if (error instanceof Anthropic.RateLimitError) return 'Hay muchas consultas seguidas. Esperá unos segundos y probá de nuevo.'
  if (error instanceof Anthropic.BadRequestError) return 'No pude procesar la conversación. Probá empezar una nueva.'
  if (error instanceof Anthropic.APIConnectionError) return 'No me pude conectar con el servicio de IA. Revisá la conexión.'
  if (error instanceof Anthropic.APIError) return `El servicio de IA respondió con un error (${error.status}). Probá de nuevo en un rato.`
  return 'Ocurrió un error inesperado. Probá de nuevo.'
}

export async function POST(req: Request) {
  if (!mismoOrigen(req)) return Response.json({ error: 'No autorizado' }, { status: 403 })
  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json(
      { error: 'Falta configurar ANTHROPIC_API_KEY en el servidor (.env.local o variables de Vercel).' },
      { status: 500 }
    )
  }

  let mensajes: Anthropic.Beta.BetaMessageParam[]
  try {
    const cuerpo = await req.json()
    mensajes = cuerpo?.mensajes
    if (!Array.isArray(mensajes) || mensajes.length === 0 || mensajes[0]?.role !== 'user') throw new Error()
  } catch {
    return Response.json({ error: 'Pedido inválido' }, { status: 400 })
  }

  const cliente = crearCliente()
  const codificador = new TextEncoder()

  const flujo = new ReadableStream({
    async start(controller) {
      const enviar = (evento: Record<string, unknown>) =>
        controller.enqueue(codificador.encode(JSON.stringify(evento) + '\n'))

      try {
        for (let vuelta = 0; vuelta < MAX_VUELTAS; vuelta++) {
          const respuesta = await cliente.beta.messages.create({
            model: MODELO,
            max_tokens: 16000,
            output_config: { effort: 'medium' },
            // Si el modelo rechaza un pedido por sus filtros, el servidor reintenta con otro modelo
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            cache_control: { type: 'ephemeral' },
            system: [
              { type: 'text', text: SISTEMA, cache_control: { type: 'ephemeral' } },
              { type: 'text', text: contextoFechaAR() },
            ],
            tools: DEFINICIONES,
            messages: mensajes,
          })

          mensajes = [...mensajes, { role: 'assistant', content: respuesta.content }]

          for (const bloque of respuesta.content) {
            if (bloque.type === 'text' && bloque.text.trim()) enviar({ tipo: 'texto', texto: bloque.text })
          }

          if (respuesta.stop_reason === 'pause_turn') continue
          if (respuesta.stop_reason === 'refusal') {
            enviar({ tipo: 'texto', texto: 'Con eso no te puedo ayudar. ¿Querés consultar otra cosa?' })
            break
          }
          if (respuesta.stop_reason === 'max_tokens') {
            enviar({ tipo: 'texto', texto: '_(La respuesta quedó cortada por ser muy larga. Pedime algo más acotado.)_' })
            break
          }

          const usos = respuesta.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
          if (usos.length === 0) break

          // Se ejecutan en paralelo y todos los resultados vuelven en un solo mensaje
          const resultados = await Promise.all(
            usos.map(async (uso): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
              const herramienta = HERRAMIENTAS.get(uso.name)
              if (!herramienta) {
                return { type: 'tool_result', tool_use_id: uso.id, is_error: true, content: 'Herramienta desconocida.' }
              }
              enviar({ tipo: 'estado', texto: herramienta.estado })
              const entrada = (uso.input && typeof uso.input === 'object' ? uso.input : {}) as Record<string, unknown>
              try {
                if (herramienta.tipo === 'consulta') {
                  const { resultado, evento } = await herramienta.ejecutar(entrada)
                  if (evento) enviar(evento as EventoUI)
                  return { type: 'tool_result', tool_use_id: uso.id, content: JSON.stringify(resultado) }
                }
                const { titulo, detalles } = await herramienta.preparar(entrada)
                enviar({ tipo: 'propuesta', id: uso.id, herramienta: uso.name, entrada, titulo, detalles })
                return {
                  type: 'tool_result',
                  tool_use_id: uso.id,
                  content:
                    'Propuesta mostrada a la persona con botones Confirmar / Cancelar. TODAVÍA NO SE GUARDÓ NADA. ' +
                    `Resumen que vio: ${titulo} — ${detalles.join(' | ')}`,
                }
              } catch (error) {
                const motivo = error instanceof Error ? error.message : 'Error desconocido'
                return { type: 'tool_result', tool_use_id: uso.id, is_error: true, content: motivo }
              }
            })
          )

          mensajes = [...mensajes, { role: 'user', content: resultados }]
          if (vuelta === MAX_VUELTAS - 1) {
            enviar({ tipo: 'texto', texto: '_(Me llevó demasiados pasos. Probá dividir el pedido en partes.)_' })
          }
        }
        enviar({ tipo: 'fin', mensajes })
      } catch (error) {
        console.error('Error del asistente:', error)
        enviar({ tipo: 'error', texto: mensajeDeError(error) })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(flujo, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    },
  })
}
