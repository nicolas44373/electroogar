// Protección básica de las rutas del asistente: solo aceptan pedidos hechos desde
// la propia app (mismo dominio). Evita que otro sitio use la ruta desde un navegador.
export function mismoOrigen(req: Request): boolean {
  const origen = req.headers.get('origin')
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host')
  if (!origen || !host) return false
  try {
    return new URL(origen).host === host
  } catch {
    return false
  }
}
