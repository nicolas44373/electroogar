'use client'
import { LogOut, Zap } from 'lucide-react'
import PanelNotificaciones from '@/app/cobranzas/components/PanelNotificaciones'

// Pantalla única del usuario cobrador: solo ve las cuotas vencidas y las de hoy,
// y solo puede registrar pagos y reprogramar. No hay menú ni acceso a otras secciones.
export default function VistaCobrador({ onLogout }: { onLogout: () => void }) {
  return (
    <>
      <nav className="fixed top-0 left-0 right-0 z-40 bg-[#0F4C81] dark:bg-surface dark:border-b dark:border-line text-white shadow-e2" aria-label="Barra del cobrador">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-16">
            <div className="flex items-center gap-3">
              <div className="icon-tile w-9 h-9 bg-white/15 text-white">
                <Zap className="w-5 h-5" />
              </div>
              <div className="leading-tight">
                <p className="font-semibold text-base">Electro Hogar</p>
                <p className="text-xs text-white/70">Cobrador</p>
              </div>
            </div>
            <button
              onClick={onLogout}
              className="flex items-center gap-2 min-h-[44px] px-4 rounded-lg text-sm font-medium text-white/80 hover:text-white hover:bg-white/10 border border-white/20 transition-colors"
            >
              <LogOut className="w-4 h-4" />
              <span>Cerrar sesión</span>
            </button>
          </div>
        </div>
      </nav>
      <div className="h-16" />
      <main className="page">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <PanelNotificaciones onActualizar={() => {}} modoCobrador />
        </div>
      </main>
    </>
  )
}
