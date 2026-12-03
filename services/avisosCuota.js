// Aviso de cuota por correo (diciembre de 2026): además de la franja de la
// app, un correo cuando la cuota entra en "por vencer" (7 días antes, 30 si es
// anual) y otro cuando vence. Uno por usuario, por vencimiento y por tipo: si
// paga y la cuota vuelve a vencer, hay avisos nuevos para la fecha nueva.
//
// - Lo revisa el propio servidor cada 6 horas (y un rato después de arrancar),
//   solo entre las 8 y las 20 de Paraguay: nadie recibe un correo de su
//   suscripción a las 3 de la mañana. No hace falta un servicio aparte.
// - avisos_cuota_enviados (sql/018) tiene la fila de cada aviso, POR USUARIO
//   (Case, B5: con varios usuarios por cuenta, si el correo de uno fallaba se
//   le volvía a mandar a todos). Antes de mandar se reserva (la clave primaria
//   impide que dos chequeos lo manden los dos) y después se marca enviado_at.
//   Si el envío falla, se borra la reserva y se reintenta en el chequeo
//   siguiente. Una reserva sin enviado_at de hace más de 1 hora (el servidor
//   se reinició en medio) se vuelve a tomar.
// - Dentro del cupo diario de correos (categoría 'cuota', services/cupoCorreos.js):
//   sin cupo, se corta y sigue en el chequeo siguiente.
// - Solo cuentas ACTIVAS: la suspendida no tiene cuota que corra (y no entra).
//   Sin pagos registrados, ningún aviso (la cuenta del estudio). Al estrenar
//   (sql/018) las que ya estaban vencidas o por vencer quedaron como avisadas.
// - Sin montos ni datos de cobranza (como la franja): no hay a quién pagarle
//   desde el sistema.
import { estadoCuota, hoyEnParaguay } from '../utils/cuotas.js'
import { enviarCorreo } from './correo.js'
import { reservarCupo } from './cupoCorreos.js'
import { correoCuota } from '../utils/plantillasCorreo.js'
import { registrarError } from '../utils/log.js'

const CADA_MS = 6 * 60 * 60 * 1000
const PRIMERA_VEZ_MS = 2 * 60 * 1000 // un rato después de arrancar (no en pleno deploy)
const HORA_DESDE = 8
const HORA_HASTA = 20

const horaEnParaguay = (ahora = new Date()) => Number(ahora.toLocaleString('en-US', { timeZone: 'America/Asuncion', hour: '2-digit', hour12: false })) % 24

// Reserva el aviso de un usuario. true si le toca mandarlo: no estaba, o
// estaba sin enviar desde hace más de 1 hora.
async function reservar(db, { cuentaId, userId, pagadoHasta, tipo }) {
    const { rows } = await db.raw(`
        INSERT INTO avisos_cuota_enviados (cuenta_id, user_id, pagado_hasta, tipo)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (user_id, pagado_hasta, tipo) DO UPDATE SET reservado_at = now()
          WHERE avisos_cuota_enviados.enviado_at IS NULL
            AND avisos_cuota_enviados.reservado_at < now() - interval '1 hour'
        RETURNING user_id`, [cuentaId, userId, pagadoHasta, tipo])
    return rows.length > 0
}

// Revisa todas las cuentas y manda los avisos que falten. Devuelve
// { enviados, fallidos, sinCupo }.
export async function revisarAvisosCuota(db, { hoy = hoyEnParaguay() } = {}) {
    const cuentas = await db('cuentas as c')
        .join('cuentas_facturacion as f', 'f.cuenta_id', 'c.id')
        .joinRaw('JOIN LATERAL (SELECT max(hasta) AS pagado_hasta FROM pagos_cuenta WHERE cuenta_id = c.id AND anulado_at IS NULL) AS pg ON pg.pagado_hasta IS NOT NULL')
        .where('c.estado', 'activa')
        .select('c.id', 'f.modalidad', 'pg.pagado_hasta')
    let enviados = 0
    let fallidos = 0
    for (const c of cuentas) {
        const { estado, dias } = estadoCuota({ pagadoHasta: c.pagado_hasta, modalidad: c.modalidad, suspendida: false }, hoy)
        if (estado !== 'por_vencer' && estado !== 'vencida') continue
        const usuarios = await db('users').where({ cuenta_id: c.id }).orderBy('id').select('id', 'name', 'email')
        for (const u of usuarios) {
            const clave = { user_id: u.id, pagado_hasta: c.pagado_hasta, tipo: estado }
            if (!(await reservar(db, { cuentaId: c.id, userId: u.id, pagadoHasta: c.pagado_hasta, tipo: estado }))) continue
            if (!(await reservarCupo(db, 'cuota'))) {
                // Sin cupo por hoy: se suelta la reserva y sigue el próximo chequeo
                await db('avisos_cuota_enviados').where(clave).whereNull('enviado_at').del()
                return { enviados, fallidos, sinCupo: true }
            }
            const r = await enviarCorreo({ para: u.email, tipo: `cuota_${estado}`, ...correoCuota({ nombre: u.name, estado, pagadoHasta: c.pagado_hasta, dias }) })
            if (r.ok) {
                await db('avisos_cuota_enviados').where(clave).update({ enviado_at: db.fn.now() })
                enviados++
            } else {
                await db('avisos_cuota_enviados').where(clave).whereNull('enviado_at').del()
                fallidos++
            }
        }
    }
    return { enviados, fallidos, sinCupo: false }
}

// Arranca el chequeo periódico (lo llama server.js). Devuelve una función para
// pararlo (tests).
export function programarAvisosCuota(db) {
    let corriendo = false
    const revisar = async () => {
        if (corriendo) return
        const hora = horaEnParaguay()
        if (hora < HORA_DESDE || hora >= HORA_HASTA) return
        corriendo = true
        try {
            const { enviados, fallidos, sinCupo } = await revisarAvisosCuota(db)
            if (enviados || fallidos || sinCupo) console.log(`Avisos de cuota por correo: ${enviados} enviados, ${fallidos} fallidos${sinCupo ? ', sin cupo por hoy' : ''}.`)
        } catch (err) {
            registrarError('Avisos de cuota', err)
        } finally {
            corriendo = false
        }
    }
    const primera = setTimeout(revisar, PRIMERA_VEZ_MS)
    const intervalo = setInterval(revisar, CADA_MS)
    // Que no mantengan vivo el proceso (los scripts, los tests)
    primera.unref(); intervalo.unref()
    return () => { clearTimeout(primera); clearInterval(intervalo) }
}
