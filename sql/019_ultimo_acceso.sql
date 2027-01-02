-- Último acceso (enero de 2027): el día del último pedido autenticado de cada
-- usuario, para el panel comercial ("Último acceso" en la lista y la ficha).
-- Lo escribe utils/ultimoAcceso.js desde requireAuth, a lo sumo una vez por
-- usuario y por día.
--
-- Solo el DÍA (en hora de Paraguay), sin hora ni IP ni qué se hizo: es lo que
-- necesita el equipo comercial y nada más.
--
-- Por usuario y no por cuenta: con el plan para agencias habrá varios usuarios
-- por cuenta, y el panel muestra el más reciente (max).
--
-- Arranca vacía para todos: no hay de dónde sacar el dato de antes. El panel
-- lo muestra como "Sin registro" y aclara desde cuándo se registra.
--
-- Compatible con el backend anterior: columna nueva, sin valor por defecto
-- (en Postgres, agregarla no reescribe la tabla) y que el backend viejo no usa.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE users ADD COLUMN ultimo_acceso DATE;

COMMIT;
