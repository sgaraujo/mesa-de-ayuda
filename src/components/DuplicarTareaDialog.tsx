import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import type { TicketArchivo, TicketConRelaciones } from '../types/database'

export interface OpcionesDuplicar {
  descripcion: boolean
  subtareas: boolean
  adjuntos: boolean
  comentarios: boolean
}

export type ArchivoOrigen = Pick<TicketArchivo, 'id' | 'ruta' | 'comentario_id'>

interface DuplicarTareaDialogProps {
  ticket: TicketConRelaciones
  procesando: boolean
  onConfirmar: (opciones: OpcionesDuplicar, archivos: ArchivoOrigen[]) => void
  onCancelar: () => void
}

// Elige qué se copia al duplicar una tarea (migración 0062). Título,
// proyecto, tipo, prioridad, responsables y tiempo propuesto se copian
// siempre; lo demás, según las casillas. Por defecto solo la estructura
// (descripción y subtareas), sin el historial de archivos y comentarios.
export function DuplicarTareaDialog({ ticket, procesando, onConfirmar, onCancelar }: DuplicarTareaDialogProps) {
  const cancelarRef = useRef<HTMLButtonElement>(null)
  const [archivos, setArchivos] = useState<ArchivoOrigen[] | null>(null)
  const [totalComentarios, setTotalComentarios] = useState<number | null>(null)
  const [errorCarga, setErrorCarga] = useState(false)

  const tieneDescripcion = ticket.descripcion.trim() !== ''
  const totalSubtareas = ticket.subtareas_total ?? 0
  const [opciones, setOpciones] = useState<OpcionesDuplicar>({
    descripcion: tieneDescripcion,
    subtareas: totalSubtareas > 0,
    adjuntos: false,
    comentarios: false,
  })

  useEffect(() => {
    let vigente = true
    void Promise.all([
      supabase.from('ticket_archivos').select('id, ruta, comentario_id').eq('ticket_id', ticket.id),
      supabase.from('ticket_comentarios').select('id', { count: 'exact', head: true }).eq('ticket_id', ticket.id),
    ]).then(([resArchivos, resComentarios]) => {
      if (!vigente) return
      setErrorCarga(!!resArchivos.error || !!resComentarios.error)
      setArchivos((resArchivos.data as ArchivoOrigen[] | null) ?? [])
      setTotalComentarios(resComentarios.count ?? 0)
    })
    return () => { vigente = false }
  }, [ticket.id])

  useEffect(() => {
    cancelarRef.current?.focus()
    // En captura y sin propagar: Escape cierra solo este diálogo, no el detalle.
    function cerrarConEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (!procesando) onCancelar()
    }
    document.addEventListener('keydown', cerrarConEscape, true)
    return () => document.removeEventListener('keydown', cerrarConEscape, true)
  }, [onCancelar, procesando])

  const cargando = archivos === null || totalComentarios === null
  const totalAdjuntos = (archivos?.length ?? 0) + (ticket.archivo_url ? 1 : 0)

  const filas: { clave: keyof OpcionesDuplicar; etiqueta: string; detalle: string; disponible: boolean }[] = [
    {
      clave: 'descripcion',
      etiqueta: 'Descripción',
      detalle: tieneDescripcion ? 'El texto de la solicitud.' : 'La tarea no tiene descripción.',
      disponible: tieneDescripcion,
    },
    {
      clave: 'subtareas',
      etiqueta: 'Subtareas',
      detalle: totalSubtareas > 0
        ? `${totalSubtareas} · pendientes, con sus responsables y horas estimadas, sin horas ejecutadas.`
        : 'La tarea no tiene subtareas.',
      disponible: totalSubtareas > 0,
    },
    {
      clave: 'adjuntos',
      etiqueta: 'Archivos adjuntos',
      detalle: cargando ? 'Cargando…' : totalAdjuntos > 0
        ? `${totalAdjuntos} · los de la solicitud y los de los comentarios.`
        : 'La tarea no tiene archivos.',
      disponible: !cargando && totalAdjuntos > 0,
    },
    {
      clave: 'comentarios',
      etiqueta: 'Comentarios',
      detalle: cargando ? 'Cargando…' : (totalComentarios ?? 0) > 0
        ? `${totalComentarios} · con su autor y fecha, sin volver a avisar ni mencionar a nadie.`
        : 'La tarea no tiene comentarios.',
      disponible: !cargando && (totalComentarios ?? 0) > 0,
    },
  ]

  return (
    // Se dibuja dentro del detalle: el clic no debe llegar a su overlay, que lo cerraría.
    <div
      className="modal-overlay modal-overlay--confirmacion"
      onMouseDown={() => !procesando && onCancelar()}
      onClick={(event) => event.stopPropagation()}
    >
      <div
        className="confirm-dialog confirm-dialog--normal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="duplicar-titulo"
        aria-describedby="duplicar-descripcion"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="confirm-dialog__icono" aria-hidden="true">?</div>
        <h2 id="duplicar-titulo">¿Duplicar la tarea #{ticket.numero}?</h2>
        <p id="duplicar-descripcion">
          Se creará una tarea nueva en curso con el mismo título, proyecto, prioridad y responsables. Elige qué más se copia:
        </p>

        <fieldset className="duplicar__opciones" disabled={procesando}>
          <legend className="sr-only">Información a copiar</legend>
          {filas.map((fila) => (
            <label key={fila.clave} className={`duplicar__opcion${fila.disponible ? '' : ' duplicar__opcion--vacia'}`}>
              <input
                type="checkbox"
                checked={fila.disponible && opciones[fila.clave]}
                disabled={!fila.disponible}
                onChange={(e) => setOpciones((prev) => ({ ...prev, [fila.clave]: e.target.checked }))}
              />
              <span>
                <strong>{fila.etiqueta}</strong>
                <small>{fila.detalle}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {errorCarga && <p className="auth-error">No se pudieron revisar todos los archivos o comentarios de la tarea.</p>}

        <div className="confirm-dialog__acciones">
          <button ref={cancelarRef} type="button" className="confirm-dialog__cancelar" onClick={onCancelar} disabled={procesando}>
            Cancelar
          </button>
          <button
            type="button"
            className="confirm-dialog__confirmar"
            disabled={procesando || cargando}
            onClick={() => onConfirmar({
              descripcion: tieneDescripcion && opciones.descripcion,
              subtareas: totalSubtareas > 0 && opciones.subtareas,
              adjuntos: totalAdjuntos > 0 && opciones.adjuntos,
              comentarios: (totalComentarios ?? 0) > 0 && opciones.comentarios,
            }, archivos ?? [])}
          >
            {procesando ? 'Duplicando...' : 'Duplicar'}
          </button>
        </div>
      </div>
    </div>
  )
}
