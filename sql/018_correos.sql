-- Correos (diciembre de 2026): "Olvidé mi contraseña", el link de activación
-- por correo y el aviso de cuota por correo. Con la revisión de Case.
--
-- activaciones_usuario.motivo: el mismo link de un solo uso sirve para dos
-- cosas, con vigencias distintas:
--   'activacion'  crear la contraseña al dar de alta la cuenta (72 h). NUNCA
--                 reemplaza una contraseña que ya existe (lo controla
--                 controllers/activarCuenta.js): así, aunque un operador vea
--                 un link de activación, no puede entrar a una cuenta activada;
--   'restablecer' "olvidé mi contraseña", pedido desde el login o desde el
--                 panel (1 h). Le llega SOLO al correo del cliente: el
--                 operador nunca lo ve (cierra el riesgo aceptado de la etapa
--                 3 del panel).
-- Sigue habiendo un solo link vigente por usuario (el índice de 016).
--
-- avisos_cuota_enviados: un aviso de cuota por correo por USUARIO (con el plan
-- para agencias habrá varios por cuenta), por fecha de vencimiento y por tipo
-- ('por_vencer' o 'vencida'). Se reserva antes de mandar (la clave primaria
-- impide mandarlo dos veces) y se marca enviado_at después: una reserva sin
-- enviar de más de 1 hora (el proceso se cortó) se reintenta. Al borrar una
-- cuenta, se borran sus filas (services/borrarCuenta.js).
-- Al correr este SQL, las cuentas que YA tienen la cuota vencida o por vencer
-- quedan como avisadas (decisión de Carlos, diciembre de 2026): el correo
-- empieza a salir con los vencimientos siguientes, no de golpe por algo viejo.
--
-- envios_correo: cuántos correos se mandaron cada día y de qué tipo, para el
-- cupo diario (services/cupoCorreos.js; el plan gratis de Resend manda 100
-- por día). Sin direcciones ni nada de la cuenta: solo el tipo y el día.
--
-- auditoria_admin.origen suma 'app': lo que hace el propio cliente desde la
-- app (pedir restablecer, activar, cambiar la contraseña con un link).
--
-- Compatible con el backend anterior: columna con valor por defecto, tablas
-- nuevas y un CHECK más amplio.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE activaciones_usuario
  ADD COLUMN motivo TEXT NOT NULL DEFAULT 'activacion' CHECK (motivo IN ('activacion', 'restablecer'));

CREATE TABLE avisos_cuota_enviados (
  cuenta_id     INTEGER     NOT NULL REFERENCES cuentas(id),
  user_id       INTEGER     NOT NULL REFERENCES users(id),
  pagado_hasta  DATE        NOT NULL,
  tipo          TEXT        NOT NULL CHECK (tipo IN ('por_vencer', 'vencida')),
  reservado_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  enviado_at    TIMESTAMPTZ,
  PRIMARY KEY (user_id, pagado_hasta, tipo)
);
CREATE INDEX avisos_cuota_enviados_cuenta_idx ON avisos_cuota_enviados (cuenta_id);

CREATE TABLE envios_correo (
  id          BIGSERIAL   PRIMARY KEY,
  dia         DATE        NOT NULL,
  tipo        TEXT        NOT NULL,
  creado_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX envios_correo_dia_idx ON envios_correo (dia, tipo);

ALTER TABLE auditoria_admin DROP CONSTRAINT auditoria_admin_origen_check;
ALTER TABLE auditoria_admin ADD CONSTRAINT auditoria_admin_origen_check CHECK (origen IN ('panel', 'script', 'app'));

-- Las cuotas que ya están vencidas o por vencer quedan como avisadas (ver arriba).
-- "Hoy" en Paraguay; por vencer: 7 días o menos (30 si es anual), como
-- utils/cuotas.js.
WITH hoy AS (SELECT (now() AT TIME ZONE 'America/Asuncion')::date AS d),
cuotas AS (
  SELECT c.id AS cuenta_id, f.modalidad, max(p.hasta) AS pagado_hasta
  FROM cuentas c
  JOIN cuentas_facturacion f ON f.cuenta_id = c.id
  JOIN pagos_cuenta p ON p.cuenta_id = c.id AND p.anulado_at IS NULL
  WHERE c.estado = 'activa'
  GROUP BY c.id, f.modalidad
),
avisadas AS (
  SELECT q.cuenta_id, q.pagado_hasta,
    CASE WHEN q.pagado_hasta < hoy.d THEN 'vencida' ELSE 'por_vencer' END AS tipo
  FROM cuotas q, hoy
  WHERE q.pagado_hasta - hoy.d <= CASE WHEN q.modalidad = 'anual' THEN 30 ELSE 7 END
)
INSERT INTO avisos_cuota_enviados (cuenta_id, user_id, pagado_hasta, tipo, enviado_at)
SELECT a.cuenta_id, u.id, a.pagado_hasta, t.tipo, now()
FROM avisadas a
JOIN users u ON u.cuenta_id = a.cuenta_id
-- Una vencida tampoco tiene que recibir después el "por vencer" de esa fecha
CROSS JOIN LATERAL (SELECT unnest(CASE WHEN a.tipo = 'vencida' THEN ARRAY['por_vencer', 'vencida'] ELSE ARRAY['por_vencer'] END) AS tipo) t
ON CONFLICT DO NOTHING;

COMMIT;
