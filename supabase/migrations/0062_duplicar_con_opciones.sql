-- Duplicar eligiendo qué se copia, y repeticiones limpias.
--
-- 1. Duplicar (0028): quien duplica elige si la copia lleva la descripción,
--    las subtareas, los archivos y los comentarios del original. El cliente
--    crea la tarea como antes (con o sin descripción) y, si eligió algo más,
--    copia los archivos en Storage y llama a copiar_contenido_duplicado(),
--    que registra subtareas, comentarios y archivos en una sola operación
--    (ticket_comentarios y ticket_archivos no tienen policies de escritura).
--
--    · Subtareas: título, responsable (si sigue en el área), horas estimadas
--      y orden; arrancan pendientes y sin horas ejecutadas.
--    · Comentarios: con su autor y su fecha originales y copiado_de = el
--      comentario original. No avisan a nadie ni copian las menciones (una
--      mención da acceso a la tarea), y no cuentan como actividad en las
--      estadísticas (actividad_tickets, 0060).
--    · Archivos: los de la creación y los de los comentarios. Si se copian
--      también los comentarios, cada archivo queda en su comentario; si no,
--      quedan como archivos de la creación de la copia.
--
-- 2. Repetición (0044, 0048, 0055): la copia ya no lleva el adjunto antiguo
--    de la original (tickets.archivo_url). Nunca copió comentarios ni
--    archivos de ticket_archivos, y las subtareas llegan pendientes y sin
--    horas ejecutadas: cada repetición empieza limpia.

alter table ticket_comentarios
  add column if not exists copiado_de uuid references ticket_comentarios(id) on delete set null;

-- Igual que en 0026, sin avisar los comentarios copiados.
create or replace function public.notificar_comentario()
returns trigger language plpgsql security definer set search_path = public
as $$
declare
  t tickets%rowtype;
  destinatario uuid;
begin
  if new.copiado_de is not null then
    return new;
  end if;

  select * into t from tickets where id = new.ticket_id;
  for destinatario in
    select distinct d from (
      select t.solicitante_id as d
      union select t.asignado_a
      union select profile_id from ticket_asignados where ticket_id = new.ticket_id
    ) involucrados
    where d is not null
  loop
    perform public.notificar(destinatario, 'comentario', new.ticket_id, new.autor_id, left(new.texto, 280), new.id);
  end loop;
  return new;
end;
$$;

-- p_archivos: [{ "origen": "<id en ticket_archivos del original>", "ruta": "<ruta nueva en Storage>" }]
-- La ruta va en comentarios/<copia>/ si el archivo queda en un comentario
-- copiado y en solicitudes/<copia>/ si no.
create or replace function public.copiar_contenido_duplicado(
  p_copia uuid,
  p_subtareas boolean,
  p_comentarios boolean,
  p_archivos jsonb default '[]'
)
returns void language plpgsql security definer set search_path = public
as $$
declare
  c tickets%rowtype;
  o tickets%rowtype;
  archivos jsonb := coalesce(p_archivos, '[]');
  archivo jsonb;
  a ticket_archivos%rowtype;
  k ticket_comentarios%rowtype;
  mapa jsonb := '{}';
  v_nuevo uuid;
  v_comentario uuid;
  v_ruta text;
  v_carpeta text;
  copiado text[] := '{}';
  n integer;
begin
  select * into c from tickets where id = p_copia;
  if not found or c.duplicado_de is null or c.solicitante_id is distinct from auth.uid()
     or not public.usuario_activo()
     or not public.puedo_gestionar_ticket(p_copia)
     or not public.puedo_ver_ticket(c.duplicado_de) then
    raise exception 'No puedes copiar contenido en esta tarea' using errcode = '42501';
  end if;
  select * into o from tickets where id = c.duplicado_de;

  -- Solo al crear la copia, una vez.
  if c.created_at < now() - interval '1 hour'
     or exists (select 1 from ticket_subtareas where ticket_id = p_copia)
     or exists (select 1 from ticket_comentarios where ticket_id = p_copia)
     or exists (select 1 from ticket_archivos where ticket_id = p_copia) then
    raise exception 'El contenido de esta copia ya se cargó' using errcode = '22023';
  end if;

  if jsonb_typeof(archivos) <> 'array' then
    raise exception 'Lista de archivos no válida' using errcode = '22023';
  end if;

  if p_subtareas then
    -- Responsables que ya no son del área quedan sin asignar (0042 lo exige).
    insert into ticket_subtareas (ticket_id, titulo, responsable_id, tiempo_estimado_horas, orden)
    select p_copia, s.titulo,
           case when exists (
             select 1 from area_miembros m where m.area_id = c.area_id and m.profile_id = s.responsable_id
           ) then s.responsable_id end,
           s.tiempo_estimado_horas, s.orden
    from ticket_subtareas s
    where s.ticket_id = o.id
    order by s.orden, s.created_at;
    get diagnostics n = row_count;
    if n > 0 then copiado := copiado || format('%s subtareas', n); end if;
  end if;

  if p_comentarios then
    n := 0;
    for k in select * from ticket_comentarios where ticket_id = o.id order by created_at loop
      -- Un comentario que solo tenía archivos queda vacío si no se copian.
      if length(trim(k.texto)) = 0 and not exists (
        select 1 from jsonb_array_elements(archivos) e
        join ticket_archivos x on x.id = (e->>'origen')::uuid
        where x.comentario_id = k.id
      ) then
        continue;
      end if;
      insert into ticket_comentarios (ticket_id, autor_id, texto, created_at, copiado_de)
      values (p_copia, k.autor_id, k.texto, k.created_at, k.id)
      returning id into v_nuevo;
      mapa := mapa || jsonb_build_object(k.id::text, v_nuevo);
      n := n + 1;
    end loop;
    if n > 0 then copiado := copiado || format('%s comentarios', n); end if;
  end if;

  n := 0;
  for archivo in select * from jsonb_array_elements(archivos) loop
    select * into a from ticket_archivos
    where id = (archivo->>'origen')::uuid and ticket_id = o.id;
    if not found then
      raise exception 'Archivo no válido' using errcode = '22023';
    end if;

    v_comentario := case when a.comentario_id is not null then (mapa->>a.comentario_id::text)::uuid end;
    v_carpeta := case when v_comentario is not null then 'comentarios/' else 'solicitudes/' end || p_copia::text || '/';
    v_ruta := archivo->>'ruta';
    if v_ruta is null or v_ruta not like v_carpeta || '%'
       or not exists (select 1 from storage.objects s where s.bucket_id = 'ticket-imagenes' and s.name = v_ruta) then
      raise exception 'Archivo no válido: %', a.nombre using errcode = '22023';
    end if;

    insert into ticket_archivos (ticket_id, comentario_id, subido_por, ruta, nombre, tamano, tipo, created_at)
    values (p_copia, v_comentario, a.subido_por, v_ruta, a.nombre, a.tamano, a.tipo,
            case when v_comentario is not null then a.created_at else now() end);
    n := n + 1;
  end loop;
  if n > 0 then copiado := copiado || format('%s archivos', n); end if;

  if cardinality(copiado) > 0 then
    insert into ticket_cambios (ticket_id, campo, valor_anterior, valor_nuevo, changed_by)
    values (p_copia, 'duplicado', null,
      format('copió de la tarea #%s: %s', o.numero, array_to_string(copiado, ', ')), auth.uid());
  end if;
end;
$$;

revoke all on function public.copiar_contenido_duplicado(uuid, boolean, boolean, jsonb) from public, anon;
grant execute on function public.copiar_contenido_duplicado(uuid, boolean, boolean, jsonb) to authenticated;

-- Igual que en 0060, sin contar los comentarios copiados como actividad: su
-- fecha es la del comentario original, no trabajo hecho en la copia.
create or replace function public.actividad_tickets(
  p_areas uuid[],
  p_desde timestamptz default null,
  p_hasta timestamptz default null
)
returns table (ticket_id uuid, dia date, horas numeric, actividad boolean)
language sql stable set search_path = public
as $$
  with t as (
    select id, created_at, finalizado_at, coalesce(tiempo_ejecutado_horas, 0) as horas
    from tickets
    where area_id = any(p_areas)
  ),
  cambios_horas as (
    select c.ticket_id,
           c.changed_at,
           coalesce(nullif(c.valor_nuevo, '')::numeric, 0)
             - coalesce(nullif(c.valor_anterior, '')::numeric, 0) as delta
    from ticket_cambios c
    join t on t.id = c.ticket_id
    where c.campo = 'tiempo_ejecutado_horas'
  ),
  resto as (
    select t.id as ticket_id,
           coalesce(t.finalizado_at, t.created_at) as fecha,
           t.horas - coalesce(sum(ch.delta), 0) as horas
    from t
    left join cambios_horas ch on ch.ticket_id = t.id
    group by t.id, t.finalizado_at, t.created_at, t.horas
  ),
  actividad as (
    select c.ticket_id, c.changed_at as fecha
    from ticket_cambios c join t on t.id = c.ticket_id
    where (p_desde is null or c.changed_at >= p_desde)
      and (p_hasta is null or c.changed_at <= p_hasta)
    union all
    select h.ticket_id, h.changed_at
    from ticket_status_history h join t on t.id = h.ticket_id
    where (p_desde is null or h.changed_at >= p_desde)
      and (p_hasta is null or h.changed_at <= p_hasta)
    union all
    select k.ticket_id, k.created_at
    from ticket_comentarios k join t on t.id = k.ticket_id
    where k.copiado_de is null
      and (p_desde is null or k.created_at >= p_desde)
      and (p_hasta is null or k.created_at <= p_hasta)
  ),
  filas as (
    select ch.ticket_id, ch.changed_at as fecha, ch.delta as horas, false as actividad
    from cambios_horas ch
    where ch.delta <> 0
      and (p_desde is null or ch.changed_at >= p_desde)
      and (p_hasta is null or ch.changed_at <= p_hasta)
    union all
    select r.ticket_id, r.fecha, r.horas, false
    from resto r
    where r.horas <> 0
      and (p_desde is null or r.fecha >= p_desde)
      and (p_hasta is null or r.fecha <= p_hasta)
    union all
    select a.ticket_id, a.fecha, 0, true
    from actividad a
  )
  select f.ticket_id,
         (f.fecha at time zone 'America/Bogota')::date as dia,
         sum(f.horas) as horas,
         bool_or(f.actividad) as actividad
  from filas f
  group by 1, 2
  order by 1, 2;
$$;

-- Igual que en 0055, sin el adjunto antiguo de la original (archivo_url).
create or replace function public.generar_tickets_recurrentes()
returns integer language plpgsql security definer set search_path = public
as $$
declare
  meses constant text[] := array['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  dias constant text[] := array['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
  b tickets%rowtype;
  v_local timestamp;
  v_sufijo text;
  v_nuevo uuid;
  v_compromiso timestamptz;
  v_creados integer := 0;
begin
  perform set_config('app.generando_recurrencia', '1', true);

  for b in
    select * from tickets
    where recurrencia_activa
      and recurrencia_proxima <= now()
      and estado <> 'rechazado'
    for update skip locked
  loop
    v_local := b.recurrencia_proxima at time zone 'America/Bogota';
    v_sufijo := case
      when b.recurrencia_frecuencia = 'mensual'
        then meses[extract(month from v_local)::int] || ' ' || extract(year from v_local)::int
      else extract(day from v_local)::int || ' de ' || meses[extract(month from v_local)::int] || ' ' || extract(year from v_local)::int
    end;
    if b.recurrencia_frecuencia = 'semanal' then
      v_sufijo := dias[extract(isodow from v_local)::int] || ' ' || v_sufijo;
    end if;
    v_compromiso := case
      when b.recurrencia_plazo_dias is null then null
      -- Final del día del plazo, hora de Colombia.
      else greatest(
        ((v_local::date + b.recurrencia_plazo_dias) + time '23:59') at time zone 'America/Bogota',
        now() + interval '1 hour'
      )
    end;

    insert into tickets (
      titulo, descripcion, solicitante_id, empresa_solicitante, area_id, proyecto_id, tipo_id,
      prioridad, es_grupal, asignado_a, estado, tiempo_propuesto_horas,
      fecha_compromiso, recurrencia_origen
    )
    values (
      b.titulo || ' — ' || v_sufijo,
      b.descripcion, b.solicitante_id, b.empresa_solicitante, b.area_id, b.proyecto_id, b.tipo_id,
      b.prioridad, b.es_grupal, case when b.es_grupal then null else b.asignado_a end, 'pendiente',
      -- Con subtareas, el tiempo propuesto lo recalcula el trigger de 0042.
      case when coalesce(b.subtareas_total, 0) = 0 then b.tiempo_propuesto_horas end,
      v_compromiso, b.id
    )
    returning id into v_nuevo;

    insert into ticket_asignados (ticket_id, profile_id)
    select v_nuevo, profile_id from ticket_asignados where ticket_id = b.id;

    -- Responsables que ya no son del área quedan sin asignar (0042 lo exige).
    insert into ticket_subtareas (ticket_id, titulo, responsable_id, tiempo_estimado_horas, orden)
    select v_nuevo, s.titulo,
           case when exists (
             select 1 from area_miembros m where m.area_id = b.area_id and m.profile_id = s.responsable_id
           ) then s.responsable_id end,
           s.tiempo_estimado_horas, s.orden
    from ticket_subtareas s
    where s.ticket_id = b.id;

    insert into ticket_status_history (ticket_id, estado, changed_by)
    values (v_nuevo, 'pendiente', null);

    insert into ticket_cambios (ticket_id, campo, valor_anterior, valor_nuevo, changed_by)
    values (v_nuevo, 'recurrencia', null, format('se generó automáticamente de la tarea #%s (repetición %s)',
      b.numero, public.describir_frecuencia(b.recurrencia_frecuencia, b.recurrencia_dia, b.recurrencia_dias_semana)), null);

    -- Si se saltaron días (el cron no corrió), una sola copia y a la próxima fecha futura.
    update tickets
    set recurrencia_proxima = public.siguiente_fecha_recurrencia(
      b.recurrencia_frecuencia, b.recurrencia_dia, b.recurrencia_dias_semana,
      greatest(b.recurrencia_proxima, now()) + interval '1 minute')
    where id = b.id;

    v_creados := v_creados + 1;
  end loop;

  perform set_config('app.generando_recurrencia', '', true);
  return v_creados;
end;
$$;

revoke all on function public.generar_tickets_recurrentes() from public, anon, authenticated;
