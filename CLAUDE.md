# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Qué es esto

Mesa de Ayuda: app propia (no Trello) para gestionar solicitudes de trabajo del
equipo, con acceso restringido a los correos corporativos de **Inteegra**,
**Triangulum** y **Netcol** (dominios `inteegra.net.co`, `triangulum.net.co`,
`netcol.net.co` — ver `nombreEmpresa()` en [src/lib/dominio.ts](src/lib/dominio.ts)).

Stack: Vite + React 19 + TypeScript, Supabase (Postgres + Auth + RLS + Edge
Functions), desplegado en Vercel.

## Comandos

```bash
npm run dev       # servidor de desarrollo (Vite)
npm run build     # tsc -b && vite build (el build corre type-check primero)
npm run lint      # oxlint
npm run preview   # sirve el build de producción localmente
```

No hay suite de tests configurada en este proyecto.

### Supabase

```bash
supabase link --project-ref <project-ref>
supabase db push                          # aplica migraciones nuevas en supabase/migrations/
supabase functions deploy <nombre>        # despliega una Edge Function
supabase secrets set SITE_URL=...         # variables de las Edge Functions
```

Las migraciones son SQL plano, numeradas secuencialmente (`0001_...` a
`0062_...` actualmente) y nunca se editan retroactivamente — un cambio de
esquema siempre es una migración nueva.

## Arquitectura

### Flujo de acceso y roles

No hay auto-registro: un admin da de alta correos en `allowed_emails`
(`/admin/whitelist`, alta manual o CSV `correo,rol,area`). El flujo completo:

1. `/solicitar-acceso` → Edge Function `invite-user` valida el correo contra
   `allowed_emails` y el dominio permitido, genera un link de invitación con
   Supabase Auth (`generateLink`) y lo envía por **Microsoft Graph API**
   (no el SMTP de Supabase — el tenant de Microsoft 365 no permite SMTP AUTH
   básico; ver [supabase/functions/_shared/graph.ts](supabase/functions/_shared/graph.ts)).
   Siempre responde `{ ok: true }` para no filtrar por enumeración si un
   correo está en la whitelist.
2. `/crear-password` define la contraseña desde el link del correo.
2. Login normal en `/login` después de eso.

**Ingreso por cédula** (`/ingreso-cedula`, migración 0035): para quien no
tiene correo corporativo. La Edge Function `acceso-cedula` le pide a Nelyoda
(`ticketBoardIdentity`) que envíe un código de 6 dígitos al contacto personal
del empleado vigente y luego lo verifique; Nelyoda guarda el código y limita
envíos por cédula, aquí se limita por IP (`accesos_cedula`). Si es válido se
crea o reutiliza la cuenta —con su correo corporativo o, si no tiene, un
correo interno `cc-…@cedula.local` (`_shared/cedula.ts`) al que
`enviarCorreo()` nunca envía— y se devuelve un `hashed_token` que el cliente
canjea con `verifyOtp`. Esas cuentas no tienen contraseña.

Cada área es un **tablero cerrado** (migraciones 0022 y 0023; la 0022 además
creó el área `Desarrollo` y movió ahí todas las tareas, proyectos, agentes y
admins que existían antes; cada ticket y cada proyecto pertenece siempre a un
área). Roles:

- `profiles.role` / `allowed_emails.role`: `admin` es el **superadmin**
  (ve y gestiona todas las áreas y la whitelist); `lider` y `agente` crean
  además la primera membresía del área indicada en la whitelist;
  `solicitante` no entra a ningún tablero. Fuera de `admin`,
  `profiles.role` no da permisos.
- `area_miembros.rol` (`lider` | `agente`), por área; una persona puede estar
  en varias. El `lider` ve todo el tablero de su área y gestiona sus
  miembros en `/grupos`; el `agente` ve lo asignado a él más la bandeja
  general. Ninguno ve tareas, proyectos ni miembros de otras áreas.

**Solicitudes entre áreas:** cualquier usuario activo, sea o no miembro, puede
enviarle una solicitud a cualquier área desde `/nueva-solicitud`; llega sin
asignar a la bandeja de ese tablero y quien la pidió la sigue en
`/mis-solicitudes` (RLS: `solicitante_id = auth.uid()`), sin ver nada más
del tablero. Opcionalmente la dirige a una persona del área (migración 0047:
la lista sale de `miembros_area_solicitud()` y `tickets_insert` acepta un
`asignado_a` que sea miembro, vía `es_miembro_de_area()`). Desde la 0056,
las áreas con `recibe_solicitudes = false` (NOC - ETB, Operación SOMOS) no
aparecen como destino, y las de `pide_proyecto` (Operación) exigen elegir
`tickets.proyecto_rrhh` de la lista de `proyectos_rrhh()`. Desde la 0057 esa
RPC lee la tabla `proyectos_rrhh` (solo nombre y personas vigentes, variantes
de escritura unidas), que un trigger por sentencia recalcula desde
`personas_nelyoda` cada vez que escribe la sincronización. En RLS se usa `rol_en_area()`, `es_superadmin()`,
`puedo_gestionar_area()` y `puedo_gestionar_ticket()` (security definer).
El primer superadmin se inserta a mano por SQL.

En el frontend, `AreaProvider` ([src/context/AreaContext.tsx](src/context/AreaContext.tsx))
carga las áreas de la persona y el área activa (selector en el Layout). Las
páginas leen el rol con `useArea().areaActiva.rol`, nunca con `profile.role`,
y el Layout las remonta al cambiar de área.

`AuthProvider` ([src/context/AuthContext.tsx](src/context/AuthContext.tsx))
espera a que `getSession()` resuelva antes de decidir si hay perfil — hacerlo
antes causaba un parpadeo a `/login` y de vuelta que duplicaba la carga de
chunks lazy. También cierra sesión localmente si `profiles.activo` es
`false` (usuario revocado). El control de acceso por ruta vive en
[src/components/ProtectedRoute.tsx](src/components/ProtectedRoute.tsx) vía
prop `rolesPermitidos`, ver el árbol de rutas en [src/App.tsx](src/App.tsx).

### Modelo de datos y RLS

Esquema completo en `supabase/migrations/`. Piezas clave:
- `tickets`: entidad central (estado, prioridad, asignación, tiempos,
  proyecto/área). Puede ser individual (`asignado_a`) o grupal
  (`es_grupal` + tabla `ticket_asignados`, N agentes por ticket).
- `tickets.aprobacion` (migración 0032): al finalizarse, la tarea queda por
  aprobar (`null`) hasta que quien la pidió la apruebe o la rechace con
  `responder_finalizacion()`; rechazada vuelve a `pendiente`. Desde la 0052,
  si no responde en 2 horas, pg_cron (cada 5 min,
  `aprobar_finalizaciones_vencidas()`) la aprueba sola con
  `aprobacion_automatica = true`. La columna la
  controla un trigger: el cliente no la escribe directamente.
- Estado `rechazado` (migración 0038): el equipo del área rechaza con motivo
  una tarea no finalizada vía `rechazar_ticket()` (un trigger impide ponerlo
  a mano). Sale del tablero y queda en `/mis-solicitudes` con
  `tickets.motivo_rechazo`; avisa por campanita y por correo
  (`notify-finalizacion`).
- `ticket_subtareas` (migración 0042): actividades de una tarea con
  responsable (miembro del área), estado (`pendiente`/`en_proceso`/
  `finalizada`) y tiempos estimado/ejecutado. Las gestiona el equipo del área
  (`puedo_gestionar_ticket`). Un trigger guarda en `tickets` la suma de sus
  tiempos (`tiempo_propuesto_horas`/`tiempo_ejecutado_horas`) y el avance
  (`subtareas_total`/`subtareas_finalizadas`); con subtareas, esos tiempos no
  se escriben a mano (otro trigger ignora el cambio). Desde la 0043 el
  responsable de una subtarea ve la tarea (`tengo_subtarea()` en
  `puedo_ver_ticket` y `tickets_select`, como `fui_mencionado()`), recibe una
  notificación `subtarea` al ser asignado, y cada cambio de una subtarea
  queda en `ticket_cambios` con `campo = 'subtarea'` y la frase en
  `valor_nuevo`.
- Reuniones de Teams (migración 0045): la Edge Function `sincronizar-teams`
  (pg_cron cada 15 min, header `x-cron-key` = secreto `TEAMS_CRON_KEY`,
  `--no-verify-jwt`, URL y llave en Vault) lee con Graph (`Calendars.Read`
  de aplicación) los calendarios de líderes y agentes y, por cada reunión de
  Teams que organizan (no privadas), llama a `registrar_reunion_teams()`: una
  tarea en el proyecto "Reuniones" del área, Pendiente → Finalizada y
  aprobada al terminar (duración = tiempo ejecutado) → Rechazada si se
  cancela. `reuniones_teams` evita duplicados; `tickets.reunion_url` es el
  enlace para unirse.
- Repetición mensual (migración 0044): en la tarea original,
  `recurrencia_activa` + `recurrencia_dia` (1-28) + `recurrencia_plazo_dias`
  opcional; un trigger calcula `recurrencia_proxima`. pg_cron ejecuta a diario
  (6:05 a. m. Colombia) `generar_tickets_recurrentes()`, que crea la copia
  (título con el mes, mismos responsables y subtareas, fecha compromiso según
  el plazo) con `recurrencia_origen` = la original. Una copia no puede
  repetirse. Desde la 0048, `recurrencia_frecuencia` (`mensual` | `diaria` |
  `habil` = lunes a viernes, sin festivos); `recurrencia_dia` solo aplica a
  la mensual y las copias diarias llevan la fecha completa en el título.
  Desde la 0055 también `semanal`, con los días elegidos en
  `recurrencia_dias_semana` (1 = lunes … 7 = domingo; uno o varios); la
  copia lleva en el título el día de la semana y la fecha. Desde la 0062 la
  copia no lleva `archivo_url`: ninguna repetición arrastra comentarios,
  archivos ni avance de la original.
- Duplicar (migraciones 0028 y 0062): `DuplicarTareaDialog` deja elegir si la
  copia lleva descripción, subtareas, archivos y comentarios. El cliente crea
  la tarea (`duplicado_de`), copia los archivos en Storage y llama a
  `copiar_contenido_duplicado()`, que registra todo de una vez. Los
  comentarios copiados conservan autor y fecha, llevan
  `ticket_comentarios.copiado_de`, no notifican, no copian menciones y no
  cuentan como actividad en `actividad_tickets()`.
- Vencimientos (migración 0041): `tickets.fecha_compromiso` la define el
  equipo; el vencimiento se mide contra ella o, si está vacía, contra
  `fecha_requerida` (`src/lib/vencimiento.ts`: semáforo verde / amarillo a
  24 h / rojo). pg_cron llama cada 15 min a la Edge Function
  `notify-vencimientos`, que ejecuta `revisar_vencimientos()` (alertas de
  24 h, 4 h y vencida en `alertas_vencimiento`, una vez por fecha objetivo,
  más la notificación de la campanita) y envía los correos.
- `tipos_solicitud` (migración 0031): catálogo de tipos por área; si el área
  tiene tipos activos, el formulario exige elegir uno. Desde la 0051 lo
  administra el líder del área en `/grupos` (`TiposSolicitudArea`;
  `puedo_editar_tipos_area()`): agrega, renombra, ordena y desactiva; no se
  borran ni cambian de área.
- Solicitante registrado por el líder (migración 0053): en las áreas con
  `areas.registra_solicitante` (hoy Gestión IT) el líder o un superadmin, al crear desde
  "+ Nueva tarea", indica quién se la pidió (`puedo_registrar_solicitante()`).
  La lista junta los vigentes de `personas_nelyoda` y los perfiles activos
  (`usePersonasSolicitante`); si no está, se escribe a mano. La tarea sigue a
  nombre del líder (`solicitante_id`, aprobada al cerrarla él); aparte quedan
  `solicitado_por_id` (si tiene cuenta), `solicitado_por_nombre` y
  `solicitado_por_email`, que un trigger solo deja poner al crearla. Es solo
  registro: a esa persona no se le avisa nada (con cuenta, sí puede ver la
  tarea en `/mis-solicitudes` vía `puedo_ver_ticket`). Cuando quien pidió la
  tarea es quien la cierra, `notify-finalizacion` le envía solo una
  constancia, sin pedir aprobación.
- Eliminar tareas (migración 0054): solo el líder del área o el superadmin,
  y solo con la RPC `eliminar_ticket()` (no hay policy de delete en
  `tickets`). Si hay otras personas involucradas (quien la creó, `asignado_a`
  o `ticket_asignados`, sin contar a quien elimina), exige motivo, lo guarda
  en `tickets_eliminados` y les avisa: notificación `eliminada` (con
  `ticket_id` null y el número y título en `ticket_referencia`) y correo con
  la Edge Function `notify-eliminacion`. Sin involucrados se borra sin aviso.
- `fecha_requerida` y `tipo_id`, una vez definidos, solo los cambia quien
  pidió la tarea (trigger `proteger_datos_solicitante`, migración 0036).
- `ticket_status_history`: auditoría de cada cambio de estado (se inserta a
  mano junto con cada `update` de `tickets.estado`, no hay trigger).
- `ticket_cambios`: trazabilidad campo por campo (quién, cuándo, antes →
  después). A diferencia de la anterior, la llenan triggers en `tickets` y
  `ticket_asignados` (migración 0024) y no tiene policies de escritura: el
  cliente no inserta ahí, solo lee (se muestra en `HistorialCambios`).
- `ticket_comentarios` + `ticket_menciones` (migración 0025): comentarios
  inmutables con menciones `@persona`. Se crean solo con la RPC
  `comentar_ticket()`; se puede mencionar a cualquier usuario activo, y quien
  es mencionado pasa a ver esa tarea (`fui_mencionado()` en
  `puedo_ver_ticket` y `tickets_select`) y la sigue en `/mis-solicitudes`.
- `ticket_archivos` (migración 0029): adjuntos de los comentarios (uno o
  varios; Word, Excel, PDF, JPG, PNG, ZIP). El cliente los sube al bucket
  `ticket-imagenes` bajo `comentarios/<ticket_id>/` y `comentar_ticket()`
  los registra (verifica que existan en storage). Sin policies de escritura.
  Desde la migración 0040 también guarda los archivos de la creación de la
  solicitud (varios, sin `comentario_id`): el cliente crea la tarea, los sube
  bajo `solicitudes/<ticket_id>/` y los registra con
  `adjuntar_archivos_solicitud()`. `tickets.archivo_url` (un solo adjunto)
  queda solo para las solicitudes anteriores. La pestaña "Archivos" del
  detalle (`ArchivosTicket`) los consolida todos.
- `notificaciones` (migración 0026): centro de notificaciones de la app
  (campanita en el Layout, `CentroNotificaciones`). Las crean triggers en
  `tickets`, `ticket_asignados`, `ticket_comentarios` y `ticket_menciones`
  (mención, comentario, asignación, cambio de estado), independientes del
  correo; el cliente solo lee las propias, las marca con
  `marcar_notificaciones_leidas()` y las borra (una o todas) con
  `limpiar_notificaciones()` (migración 0046). Publicada en realtime.
- `profiles.recibir_correos` (migración 0058): preferencia de cada persona en
  `/configuracion` (ícono de engranaje del Layout). En `false`, las funciones
  `notify-assignment`, `notify-mention`, `notify-finalizacion` y
  `notify-vencimientos` no le envían correo; la campanita sigue igual y los
  correos de cuenta (invitación, contraseña, cambio de correo) salen siempre.
  Toda función nueva que avise actividad por correo debe filtrar por ella.
- Novedades (migración 0059): los anuncios de lo nuevo se escriben en
  [src/lib/novedades.ts](src/lib/novedades.ts) (entrada nueva al principio,
  con `id` nuevo; cada punto con `audiencia` `todos` | `equipo` | `lideres`).
  `AvisoNovedades` (en el Layout) los muestra una vez a cada persona y guarda
  el `id` más reciente en `profiles.novedad_vista`; no se muestran los
  anteriores a la creación de la cuenta. Se vuelven a ver en `/configuracion`.
- `allowed_emails`: whitelist de acceso (independiente de `profiles`).
  Su `role`/`area_id` y `area_miembros` se sincronizan en ambos sentidos:
  editar la whitelist crea la membresía (`sincronizar_whitelist_con_perfil`)
  y cada cambio en `area_miembros` recalcula el rol de la whitelist
  (`sincronizar_rol_whitelist`, migración 0037). La marca de transacción
  `app.sincronizando_rol_area` corta el ciclo entre los dos triggers.
  `origen = 'nelyoda'` marca los correos que agregó la sincronización.
- `personas_nelyoda` (migración 0034): datos corporativos que envía Nelyoda
  (Inteegrados, la plataforma de Talento Humano en Firebase, repo aparte):
  nombre, teléfono corporativo, si está vigente y sus relaciones laborales
  (empresa, área, cargo, jefe). Solo la escribe la Edge Function
  `sincronizar-nelyoda`, que además habilita como solicitante a todo empleado
  vigente, desactiva la cuenta de quien se retira y la reactiva si vuelve
  (solo si ella la desactivó; nunca a un superadmin). El cliente solo lee las
  columnas de directorio (grants por columna). Nelyoda llama una vez por cada
  escritura de un expediente y reintenta las fallidas: una ráfaga saturó la
  API y el login el 2026-11-04. Por eso solo se reescribe lo que cambió, el
  aviso de una persona sin cambios termina tras una consulta, y el secreto
  `NELYODA_SYNC_PAUSADA = '1'` hace que responda ok sin tocar la base (el
  barrido nocturno recupera lo no aplicado).
- RLS en casi todas las tablas. **Cuidado con la recursión**: la policy de
  `tickets` consulta `ticket_asignados` y viceversa, lo cual generaba
  "infinite recursion detected in policy". Se resolvió con funciones
  `security definer` (`puedo_ver_ticket`, `rol_actual`) que evitan
  re-disparar RLS en sus propias consultas — ver
  [supabase/migrations/0007_fix_recursion_rls.sql](supabase/migrations/0007_fix_recursion_rls.sql).
  Cualquier policy nueva que cruce estas tablas debe pasar por ese mismo
  patrón en vez de referenciarlas directamente.

### Tablero (BoardPage) y realtime

[src/pages/BoardPage.tsx](src/pages/BoardPage.tsx) es la pieza más compleja
del frontend. Combina:
- `@dnd-kit` para arrastrar tickets entre columnas (`tareas` sin asignar →
  `pendiente` → `en_curso` → `finalizado`); soltar en "Tareas" desasigna,
  soltar en cualquier otra columna desde "Tareas" asigna al usuario actual.
  Los tickets grupales (`es_grupal`) solo cambian de estado al arrastrar — la
  (des)asignación de agentes se maneja desde el modal de detalle, no drag&drop.
- Un canal de Supabase Realtime combinado: `broadcast` (`tickets_changed`,
  emitido por el propio cliente tras cada mutación) + `postgres_changes` en
  `tickets` y `ticket_asignados`. Ambos alimentan la misma cola de
  `ticketId`s pendientes, debounced 400ms, para refrescar solo los tickets
  que cambiaron en vez de recargar todo el tablero en cada evento.
- Solo carga tickets del área activa. Vistas distintas por rol en el área: `solicitante` ve 2 columnas (sus propias
  solicitudes), agente/admin ven 4. `vistaHistorial` (solo admin) filtra
  tickets finalizados hace más de 30 días, que de otro modo desaparecen del
  tablero activo.

### Estadísticas (StatsPage)

[src/pages/StatsPage.tsx](src/pages/StatsPage.tsx) no filtra por fecha de
creación: el periodo se aplica por separado a **creadas** (`created_at`),
**actualizadas** (algún cambio en `ticket_cambios`, `ticket_status_history`
o un comentario dentro del periodo) y **finalizadas** (`finalizado_at`). Las
"trabajadas" son la unión, y de ellas salen los conteos por persona, proyecto
y el semáforo. La actividad y las horas del periodo vienen de la RPC
`actividad_tickets()` (migración 0060, security invoker), que devuelve una
fila por tarea y día (hora de Colombia): las horas son las diferencias de
`tiempo_ejecutado_horas` registradas ese día, más lo que el historial no
explica (horas puestas al crear la tarea) en la fecha de finalización o de
creación. Las horas de una tarea con subtareas se reparten entre sus
responsables en proporción a cada subtarea. Si la RPC falla, la página
aproxima (`actividadAproximada` en [src/lib/actividad.ts](src/lib/actividad.ts))
y lo avisa. Toda consulta que pueda pasar de 1000 filas va por
`cargarPaginado()`: PostgREST corta en 1000 sin avisar.

### Edge Functions (`supabase/functions/`)

Deno, cada una en su carpeta con `index.ts`. Código compartido en `_shared/`
(`graph.ts` para envío de correo vía Microsoft Graph, `email-template.ts`
para el HTML de los correos). Funciones actuales: `invite-user`,
`reset-password`, `revoke-user`, `notify-assignment`, `notify-mention`, `send-welcome-email`,
`admin-set-password`, `admin-change-email` (cambia el correo en Auth, whitelist y perfil conservando la cuenta),
`sincronizar-nelyoda` (la llaman las Cloud Functions de Nelyoda con el header
`x-sync-key` = secreto `NELYODA_SYNC_KEY`; se despliega con `--no-verify-jwt`),
`acceso-cedula` (ingreso por cédula; usa además el secreto `NELYODA_IDENTITY_URL`), `revisar-texto` (ortografía y gramática con
LanguageTool; API pública gratuita salvo que se definan los secretos
`LANGUAGETOOL_USERNAME`/`LANGUAGETOOL_API_KEY` o `LANGUAGETOOL_URL`),
`sincronizar-teams` (reuniones de Teams como tareas; ver migración 0045),
`notify-eliminacion` (aviso al eliminar una tarea con involucrados, migración 0054),
`notify-vencimientos` (la llama pg_cron con el header `x-cron-key` =
secreto `VENCIMIENTOS_CRON_KEY`; se despliega con `--no-verify-jwt`; la URL y
la llave para el cron van en Vault),
`asistente-solicitud` ("Mejorar con IA" al crear una solicitud; Gemini con el
secreto `GEMINI_API_KEY`, la misma llave de Nelyoda, y `GEMINI_MODEL`
opcional; solo responde a solicitudes de trabajo y limita a 20 usos por
persona por hora con `usos_asistente`, migración 0039). Todas usan el service role key
(`SUPABASE_SERVICE_ROLE_KEY`, disponible automáticamente en runtime) para
saltarse RLS de forma controlada — son el único lugar donde eso es correcto.

### Estructura de `src/`

```
pages/       páginas de la app (auth, tablero, estadísticas, admin)
components/  Layout, Kanban, tarjetas, modales, gráficos
context/     AuthProvider (sesión + perfil)
hooks/       fetch de áreas, agentes, proyectos
lib/         cliente Supabase, utilidades de dominio, agregaciones para stats
types/       tipos de las tablas de Supabase (fuente de verdad: database.ts)
```

`App.tsx` carga cada página con `lazyConReintento` (wrapper sobre
`React.lazy`): si un chunk falla al pedirse (build nuevo desplegado con hashes
distintos mientras el navegador tenía la app abierta), recarga la página una
vez en vez de mostrar el error de MIME type de Vercel.

## Convenciones

- Identificadores de dominio (funciones, variables, columnas de negocio) en
  español; el código de infraestructura (tipos de React/Supabase, nombres de
  librería) en inglés. Sigue ese mismo idioma al tocar cada capa.
- `oxlint` es el único linter configurado (`react/rules-of-hooks` como
  error). No hay Prettier ni ESLint en este repo.
