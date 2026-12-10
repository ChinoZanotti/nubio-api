# Prueba de carga y capacidad (diciembre de 2026)

Medido el 10/12/2026 con `npm run prueba-capacidad` (`scripts/prueba-capacidad.js`), en la PC del desarrollador (12 núcleos, Node 24, Postgres local). Render es más lento: en producción el motor tardaba unos 155 ms por marca y acá tarda 100. Para Render, multiplicar los tiempos de CPU por 1,5.

## Volumen probado
- 300 cuentas de 500 marcas, más una de 5.000 (el tope por cuenta): 155.000 marcas.
- Los boletines cargados: 14.301 publicaciones de 106 días (mediana de 128 por boletín, máximo 253).
- Las marcas son publicaciones reales de los boletines con titulares inventados. Generan más alertas que una cartera real (ver "Alertas por marca").

## Resultados

### A. Boletín diario contra todas las marcas (lo corre el importador)
| Boletín | Pares | Tiempo | Alertas | Memoria |
|---|---|---|---|---|
| 26/11 (141 publicaciones, un día normal) | 21,9 M | 5,0 min | 12.325 | 237 MB |
| 28/07 (253, el más grande) | 39,2 M | 8,6 min | 16.113 | 238 MB |

Unos 13,5 µs por par, en línea recta: el tiempo es (marcas activas) × (publicaciones del día). Con el tope teórico (300 cuentas de 5.000 marcas, 1,5 M) el peor día tardaría unos 83 minutos.

### B. Fila del servidor (alertas de marcas nuevas o editadas)
- 100 ms por marca contra lo que sigue en plazo; la primera arma el caché de publicaciones (440 ms).
- Una importación de 1.000 marcas: 1,7 min (unos 2,5 en Render). La fila llena (5.000): 8,4 min (unos 13 en Render).
- Mientras el motor trabaja, el resto del servidor espera como mucho 21 ms por pedido: ceder el turno cada 20 ms funciona.

### C. Lectura con un año de alertas
Con unas 7 alertas por marca (1,08 M en la tabla):
| Cuenta | Alertas | `GET /alertas` | Tamaño de la respuesta | `/alertas/resumen` |
|---|---|---|---|---|
| 500 marcas | ~3.500 | 60-80 ms | 1,8 MB | 15-60 ms |
| 5.000 marcas | ~35.000 | 370-510 ms | 18 MB | 150-250 ms |

Tamaño en la base: unos 380 bytes por alerta con sus índices. **1 M de alertas ocupan unos 0,4 GB.**

### D. 30 personas usando la app a la vez
30 cuentas, cada una con un clic cada 0,2 a 1 s (unos 30 pedidos por segundo en total; con 300 clientes el uso real va a ser mucho menor). Postgres local: en Neon los números absolutos van a ser otros.
| Pedido | p50 | p95 | Con el motor trabajando (p50 / p95) |
|---|---|---|---|
| `GET /alertas/resumen` | 422 ms | 765 ms | 410 / 795 ms |
| `GET /alertas` | 537 ms | 845 ms | 490 / 852 ms |
| `GET /marcas` | 195 ms | 552 ms | 260 / 584 ms |
| `POST /boletines/marcas/buscar` | 294 ms | 693 ms | 315 / 696 ms |

Sin errores. La importación de 1.000 marcas respondió en 300 ms (el motor sigue en la fila). Login: 240 ms de mediana (bcrypt). Con 30 personas, los tiempos los marca la espera por la base (pool de 10 conexiones), no el motor. Con 3 personas, en cambio, el motor trabajando suma unos 25 ms por pedido: el tramo de 20 ms en que no suelta la CPU.

## Conclusiones

1. **Una sola instancia alcanza para 300 cuentas.** Con 30 personas a la vez, y el motor trabajando, no hubo errores y los tiempos casi no cambiaron. Mover los límites, la fila y los contadores a Redis para escalar a varias instancias no hace falta todavía.
2. **El motor no es el cuello de botella hoy.** El boletín diario con 155.000 marcas tarda entre 5 y 9 minutos y corre en el importador, no en el servidor. Crece en línea recta con las marcas: hay que actuar si pasa de unos 15 minutos (unas 270.000 marcas). Lo más simple es repartirlo en varios hilos (`worker_threads`): los pares son independientes.
3. **Lo que va a fallar primero es el espacio de las alertas.** Nunca se borran: cada año suman unas 7 por marca (lo que genera la cartera real del estudio). Con 150.000 marcas son unos 0,4 GB por año: el plan gratis de Neon (0,5 GB) se llenaba en un año; en el plan Launch (desde el 10/12/2026) no hay tope, pero cada GB se paga (US$ 0,35 por mes).
4. **`GET /alertas` devuelve todas las alertas de la cuenta, también las vencidas.** Para el estudio (1.050 marcas) serían unas 7.500 por año, ~3,8 MB por carga, y siguen creciendo. Para una cuenta de 5.000 marcas, 18 MB en el primer año. El navegador filtra y ordena todo.
5. **El resumen del contador se vuelve más lento con las alertas de TODAS las cuentas.** Para una cuenta grande, Postgres recorre la tabla entera de alertas (no tienen `cuenta_id`; se llega por las marcas). Con 1 M de alertas tarda 250 ms, y se pide en cada navegación.
6. **El login frena a más de 10 personas que entran en el mismo instante desde la misma IP.** `limitadorLogin` cuenta cada intento al llegar y descuenta los correctos al terminar: 30 logins simultáneos dieron 20 respuestas 429. En la práctica, 10 personas tendrían que tocar "Entrar" en el mismo cuarto de segundo. No se cambia; se anota.

## Qué hacer (tareas en `docs/tareas.md` del frontend)
- **Retención de alertas** (conclusiones 3, 4 y 5): borrar o archivar las alertas vencidas que nadie tocó (estado `nueva`, sin nota). Ya no son accionables (la regeneración las borra, ver I4 en "Deuda conocida"). Con eso la tabla queda en lo que está en plazo (unos 3 meses), cerca de 4 veces menos. Además, que `GET /alertas` no traiga las vencidas, o paginarla en el servidor como Boletines. Hay que preguntarle a Cilia si el estudio quiere ver el historial de las vencidas.
- **Importación automática de boletines:** si pasa a correr en Render, el motor del boletín (5-9 min de CPU con 150.000 marcas, 1,5 veces más en Render, y 240 MB de memoria) no puede ir en el proceso de la API: va en un proceso aparte (Cron Job de Render).
- **Volver a medir** antes de pasar de unas 100.000 marcas reales, o si cambia el motor.

## Cómo repetirla
Solo con el Postgres local. Tres resguardos (revisión de Case, 10/12/2026): la variable `PRUEBA_CAPACIDAD_LOCAL=si`, que no existe en Render; `DATABASE_URL` con host `localhost` y sin `host` ni `hostaddr` entre los parámetros (`pg` les da prioridad); y, ya conectado, que la base responda desde 127.0.0.1. `--servidor` también tiene que ser local.
1. En otra terminal, `PORT=3999 npm run dev`.
2. En PowerShell: `$env:PRUEBA_CAPACIDAD_LOCAL='si'; npm run prueba-capacidad -- --servidor=http://localhost:3999`. Tarda unos 20 minutos (la medición A, unos 15). `--solo=CD` corre solo la lectura y la carga HTTP.
3. El script borra al final todo lo que creó: cuentas "Prueba de capacidad n" con todos sus usuarios `@capacidad.invalid` (si una cuenta con ese nombre tiene otro usuario, no borra nada), sus marcas y alertas. También las alertas que la medición A les generó a las cuentas que ya estaban en la base: la base queda como estaba. Si se corta, la próxima corrida (o `-- --limpiar`) lo borra primero. Después de varias corridas, `VACUUM FULL alertas, marcas` devuelve el espacio.

Opciones: `--cuentas`, `--marcas`, `--grande`, `--usuarios`, `--segundos`. Reiniciar el servidor entre corridas: los limitadores viven en su memoria.

## Alertas por marca
Las marcas de la prueba generaron unas 0,56 alertas cada 1.000 publicaciones, más del doble que la cartera real del estudio (~0,22; 2.100 alertas en plazo con 1.050 marcas). Las denominaciones de los boletines son más genéricas que una cartera. Para el espacio se usó la tasa real (~7 por marca por año, con unas 32.000 publicaciones por año). Si la lista de palabras descriptivas por clase baja el ruido, el número baja.
