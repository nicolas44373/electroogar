import { fechaLocalISO } from './fechas'

// Fechas de vencimiento (YYYY-MM-DD) de cada cuota de una venta o préstamo.
// La primera cuota vence el mismo día de inicio; las siguientes según la frecuencia.
// Se trabaja con año/mes/día locales para que no se corra un día por la zona horaria.
export function fechasDeCuotas(fechaInicio: string, tipoPago: string, cantidad: number): string[] {
  const [anioInicio, mesInicio, diaInicio] = fechaInicio.split('-').map(Number)
  const inicio = new Date(anioInicio, mesInicio - 1, diaInicio)
  const fechas: string[] = []

  for (let i = 1; i <= cantidad; i++) {
    const vencimiento = new Date(inicio)
    if (i !== 1) {
      if (tipoPago === 'semanal') {
        vencimiento.setDate(vencimiento.getDate() + 7 * (i - 1))
      } else if (tipoPago === 'quincenal') {
        vencimiento.setDate(vencimiento.getDate() + 15 * (i - 1))
      } else if (tipoPago === 'mensual') {
        // Mantener el mismo día del mes; si el mes es más corto, usar su último día
        // (ej: 31/01 → 28/02, no 03/03)
        const ultimoDia = new Date(anioInicio, mesInicio - 1 + i, 0).getDate()
        vencimiento.setDate(1)
        vencimiento.setMonth(vencimiento.getMonth() + (i - 1))
        vencimiento.setDate(Math.min(diaInicio, ultimoDia))
      }
    }
    fechas.push(fechaLocalISO(vencimiento))
  }
  return fechas
}
