// Rol en profiles / whitelist. 'admin' es el superadmin (ve todas las áreas);
// 'lider' y 'agente' definen además la primera membresía del área indicada.
export type Role = 'admin' | 'lider' | 'agente' | 'solicitante'
// Rol dentro de un área (area_miembros).
export type RolArea = 'lider' | 'agente'
// 'rechazado' (migración 0038): el equipo no la va a atender; sale del tablero.
export type Estado = 'pendiente' | 'en_curso' | 'finalizado' | 'rechazado'
export type Prioridad = 'baja' | 'media' | 'alta' | 'urgente'
export type FrecuenciaRecurrencia = 'mensual' | 'diaria' | 'habil' | 'semanal'

export interface Area {
  id: string
  nombre: string
  orden: number
  // Migración 0056: false = no aparece en Nueva solicitud; true en
  // pide_proyecto = la solicitud exige el proyecto de RRHH. Opcionales: sin
  // la migración aplicada no vienen.
  recibe_solicitudes?: boolean
  pide_proyecto?: boolean
}

export interface Proyecto {
  id: string
  nombre: string
  area_id: string
}

// Catálogo de tipos de solicitud por área (migración 0031).
export interface TipoSolicitud {
  id: string
  area_id: string
  nombre: string
  orden: number
  activo: boolean
}

export interface AreaMiembro {
  area_id: string
  profile_id: string
  rol: RolArea
  created_at: string
}

export interface Profile {
  id: string
  email: string
  full_name: string | null
  area_id: string | null
  role: Role
  activo: boolean
  empresa: string
  /** Correos de notificaciones de actividad (migración 0058). */
  recibir_correos: boolean
  /** Id de la última novedad vista (src/lib/novedades.ts, migración 0059). */
  novedad_vista?: string | null
  created_at: string
}

export interface Ticket {
  id: string
  numero: number
  titulo: string
  descripcion: string
  solicitante_id: string
  empresa_solicitante: string
  asignado_a: string | null
  area_id: string
  proyecto_id: string | null
  es_grupal: boolean
  estado: Estado
  prioridad: Prioridad
  created_at: string
  updated_at: string
  finalizado_at: string | null
  fecha_requerida: string | null
  // Quien pidió la tarea cuando el líder de un área con
  // registra_solicitante (Gestión IT) la creó por ella (migración 0053):
  // con cuenta (id), elegida de Nelyoda sin cuenta (nombre y correo) o
  // escrita a mano (solo nombre). solicitante_id sigue siendo el líder.
  solicitado_por_id?: string | null
  solicitado_por_nombre?: string | null
  solicitado_por_email?: string | null
  // Fecha y hora a la que se compromete el equipo (migración 0041). El
  // vencimiento se mide contra ella o, si no hay, contra fecha_requerida.
  fecha_compromiso: string | null
  // Con subtareas (migración 0042) son la suma de las suyas y no se editan.
  tiempo_propuesto_horas: number | null
  tiempo_ejecutado_horas: number | null
  // Avance por subtareas, lo mantiene un trigger. Opcionales: sin la
  // migración aplicada no vienen.
  subtareas_total?: number
  subtareas_finalizadas?: number
  // Repetición mensual (migración 0044). En la original: si se repite, qué
  // día y con cuántos días de plazo; recurrencia_proxima la calcula la base.
  // En cada copia generada: recurrencia_origen = la original. Opcionales:
  // sin la migración aplicada no vienen.
  recurrencia_activa?: boolean
  // Migración 0048: también diaria o en días hábiles (recurrencia_dia solo
  // aplica a la mensual).
  recurrencia_frecuencia?: FrecuenciaRecurrencia
  recurrencia_dia?: number | null
  // Migración 0055: en la semanal, los días elegidos (1 = lunes … 7 = domingo).
  recurrencia_dias_semana?: number[] | null
  recurrencia_plazo_dias?: number | null
  recurrencia_proxima?: string | null
  recurrencia_origen?: string | null
  // Enlace para unirse, en las tareas importadas de una reunión de Teams
  // (migración 0045).
  reunion_url?: string | null
  archivo_url: string | null
  nota_finalizacion: string | null
  // Tarea de la que se duplicó esta (migración 0028).
  duplicado_de: string | null
  // Solo en áreas con catálogo de tipos (migración 0031).
  tipo_id: string | null
  // Proyecto al que pertenece la solicitud según la base de RRHH, en áreas
  // con pide_proyecto (migración 0056).
  proyecto_rrhh?: string | null
  // Respuesta de quien pidió la tarea a su finalización (migración 0032). En
  // una tarea finalizada, null = por aprobar; 'rechazada' sigue en la tarea
  // reabierta hasta que la vuelvan a finalizar.
  aprobacion: Aprobacion | null
  aprobacion_at: string | null
  // Aprobada sola tras 2 horas sin respuesta del solicitante (migración 0052).
  aprobacion_automatica: boolean
  // Solo en tareas rechazadas por el equipo (migración 0038).
  motivo_rechazo: string | null
}

export type Aprobacion = 'aprobada' | 'rechazada'

export interface TicketConRelaciones extends Ticket {
  solicitante: Pick<Profile, 'id' | 'full_name' | 'email'> | null
  asignado: Pick<Profile, 'id' | 'full_name' | 'email'> | null
  area: Pick<Area, 'id' | 'nombre'> | null
  proyecto: Pick<Proyecto, 'id' | 'nombre'> | null
  tipo: Pick<TipoSolicitud, 'id' | 'nombre'> | null
  asignados: { profile: Pick<Profile, 'id' | 'full_name' | 'email'> }[]
  // Solo lo trae el tablero (conteo agregado de ticket_comentarios).
  comentarios?: { count: number }[]
}

export interface TicketStatusHistory {
  id: string
  ticket_id: string
  estado: Estado
  changed_at: string
  changed_by: string | null
}

// Historial de ediciones de un ticket (lo llenan triggers, ver migración 0024).
export interface TicketCambio {
  id: number
  ticket_id: string
  campo: string
  valor_anterior: string | null
  valor_nuevo: string | null
  changed_by: string | null
  changed_at: string
}

// Comentarios de un ticket y sus menciones (@), ver migración 0025.
export interface TicketComentario {
  id: string
  ticket_id: string
  autor_id: string | null
  texto: string
  created_at: string
  // Comentario original, si se copió al duplicar la tarea (migración 0062).
  copiado_de?: string | null
}

// Archivos adjuntos en comentarios (migración 0029). El adjunto de la
// creación sigue en tickets.archivo_url.
export interface TicketArchivo {
  id: string
  ticket_id: string
  comentario_id: string | null
  subido_por: string | null
  ruta: string
  nombre: string
  tamano: number
  tipo: string | null
  created_at: string
}

// Subtareas de una tarea (migración 0042).
export type EstadoSubtarea = 'pendiente' | 'en_proceso' | 'finalizada'

export interface TicketSubtarea {
  id: string
  ticket_id: string
  titulo: string
  responsable_id: string | null
  estado: EstadoSubtarea
  tiempo_estimado_horas: number | null
  tiempo_ejecutado_horas: number | null
  orden: number
  finalizada_at: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface TicketMencion {
  comentario_id: string
  ticket_id: string
  profile_id: string
  notificado_at: string | null
}

// Centro de notificaciones (migración 0026); las crean triggers.
export type TipoNotificacion =
  | 'mencion' | 'comentario' | 'asignacion' | 'estado' | 'aprobacion' | 'rechazo' | 'solicitud_rechazada' | 'vencimiento' | 'subtarea'
  | 'eliminada'

export interface Notificacion {
  id: string
  destinatario_id: string
  tipo: TipoNotificacion
  // null en 'eliminada' (migración 0054): la tarea ya no existe y su número
  // y título quedan en ticket_referencia.
  ticket_id: string | null
  ticket_referencia?: string | null
  comentario_id: string | null
  actor_id: string | null
  detalle: string | null
  leida_at: string | null
  created_at: string
}

export interface AllowedEmail {
  email: string
  area_id: string | null
  role: Role
  invited_at: string | null
  used_at: string | null
  origen: 'manual' | 'nelyoda'
}

// Relación laboral vigente según Nelyoda (migración 0034).
export interface RelacionLaboralNelyoda {
  empresa: string | null
  proyecto: string | null
  area: string | null
  cuentaAnalitica: string | null
  cargo: string | null
  jefe: string | null
}

export interface PersonaNelyoda {
  ref: string
  email: string
  nombre: string | null
  telefono: string | null
  activo: boolean
  relaciones: RelacionLaboralNelyoda[]
  desactivo_cuenta: boolean
  actualizado_at: string
}
