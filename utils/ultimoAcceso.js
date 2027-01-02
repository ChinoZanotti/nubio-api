// Último acceso de cada usuario (users.ultimo_acceso, sql/019): el DÍA, en
// hora de Paraguay, del último pedido autenticado. Lo ve el panel comercial
// ("Último acceso"): alguien que paga y no entra está por irse.
//
// Qué se guarda: solo la fecha. Ni la hora, ni la IP, ni qué pantalla o qué
// dato se miró (el panel nunca ve la cartera; revisión de Case de la idea, A2).
//
// Cuenta cualquier pedido autenticado (requireAuth), no solo el login: con la
// sesión de 8 h, quien deja la pestaña abierta usa Nubio sin volver a entrar.
//
// Una escritura por usuario y por día como mucho:
// - el Map `anotados` recuerda a quién ya se le anotó el día de hoy, así que
//   los demás pedidos del día no tocan la base;
// - el UPDATE solo escribe si la fecha guardada es anterior: al reiniciar el
//   servidor (el Map arranca vacío) es una consulta que no cambia nada.
//
// Nunca frena ni rompe el pedido: requireAuth no espera la promesa y un error
// solo se registra. Perder un día de "último acceso" no importa; tirar un 500
// por esto, sí. Después de un fallo se pausa TODO el registro durante
// ESPERA_TRAS_FALLO_MS (no solo ese usuario; Case, B3): con la base caída, no
// suma una escritura, una espera de conexión del pool ni una línea de error
// por cada usuario, justo cuando el pool está peor.
//
// Para volver atrás: primero el backend y después, si hace falta, DROP COLUMN
// (al revés, la lista y la ficha del panel dan 500: nombran la columna).

import { hoyEnParaguay } from './cuotas.js'
import { registrarError } from './log.js'

const ESPERA_TRAS_FALLO_MS = 10 * 60 * 1000
// Tope de usuarios recordados: al pasarlo se descarta el más viejo. Sobra para
// los usuarios reales de Nubio (el mismo criterio que utils/versionToken.js).
const MAX_ENTRADAS = 10_000

// userId -> 'aaaa-mm-dd': el día ya anotado (o anotándose)
const anotados = new Map()
// Hasta cuándo (ms) está pausado el registro después de un fallo
let pausadoHasta = 0

// Anota que el usuario usó Nubio hoy. Devuelve una promesa que nunca falla:
// la cantidad de filas que cambió (1, o 0 si la fecha guardada ya era la de hoy
// o una más nueva), o false si no lo intentó o falló. `hoy` y `ahora` se
// pueden pasar en los tests.
export function registrarAcceso(db, userId, hoy = hoyEnParaguay(), ahora = Date.now()) {
    if (!Number.isInteger(userId) || anotados.get(userId) === hoy || ahora < pausadoHasta) return Promise.resolve(false)
    // Se marca ANTES de escribir: dos pedidos que llegan juntos no escriben dos veces.
    anotados.delete(userId)
    anotados.set(userId, hoy)
    if (anotados.size > MAX_ENTRADAS) anotados.delete(anotados.keys().next().value)

    return Promise.resolve()
        // Solo si la fecha guardada es anterior: nunca la hace retroceder (un
        // pedido que termina pasada la medianoche, un reinicio)
        .then(() => db('users')
            .where({ id: userId })
            .where((q) => q.whereNull('ultimo_acceso').orWhere('ultimo_acceso', '<', hoy))
            .update({ ultimo_acceso: hoy }))
        .then((filas) => Number(filas) || 0)
        .catch((err) => {
            // Se olvida el día, para anotarlo cuando termine la pausa
            if (anotados.get(userId) === hoy) anotados.delete(userId)
            pausadoHasta = ahora + ESPERA_TRAS_FALLO_MS
            registrarError('registrar último acceso', err)
            return false
        })
}

// Solo para los tests.
export function reiniciarAccesos() {
    anotados.clear()
    pausadoHasta = 0
}
