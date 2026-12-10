// Cupo diario de correos (revisión de Case de los correos, M2; decisión de
// Carlos, diciembre de 2026). El plan gratis de Resend manda 100 por día: sin
// esto, con dos correos de clientes (los de los estudios son públicos) una sola
// IP podía gastarlo con "olvidé mi contraseña", y ese día no salían ni los
// links pedidos de verdad ni, lo peor, el aviso de seguridad "tu contraseña
// cambió".
//
// Cada correo reserva un lugar ANTES de mandarse (tabla envios_correo, sin
// direcciones: solo el día de Paraguay y el tipo). Topes por categoría, para
// que lo menos importante no se coma lo importante:
//   'olvido'     ("olvidé mi contraseña" desde el login)  50 por día
//   'cuota'      (avisos de cuota)                        30 por día
//   'panel'      (alta, link, restablecer desde el panel) sin tope propio
//   'seguridad'  ("tu contraseña cambió")                  sin tope propio
// y el total no pasa de CUPO_CORREOS_DIARIO (90 por defecto; si se pasa a un
// plan pago de Resend, subirlo en Render). Al llegar a un tope queda el evento
// cupo_correos_agotado en el log. 90 y no 100 (los de Resend): los otros 10
// son del aviso de errores (services/avisoErrores.js), que no pasa por acá
// porque tiene que salir aunque la base esté caída.
// La reserva va con un lock de la base (advisory lock): dos pedidos a la vez no
// se pasan del tope.
import { hoyEnParaguay } from '../utils/cuotas.js'
import { registrarEvento } from '../utils/eventos.js'

const TOPES = { olvido: 50, cuota: 30 }
const totalDiario = () => {
    const n = Number(process.env.CUPO_CORREOS_DIARIO ?? 90)
    return Number.isInteger(n) && n > 0 ? n : 90
}
const LOCK = 7_340_201 // número fijo para el advisory lock del cupo

// true si hay lugar (y lo reserva); false si no
export async function reservarCupo(db, categoria) {
    const dia = hoyEnParaguay()
    return db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(?)', [LOCK])
        const filas = await trx('envios_correo').where({ dia }).select('tipo').count('* as n').groupBy('tipo')
        const usados = Object.fromEntries(filas.map((f) => [f.tipo, Number(f.n)]))
        // Los avisos de errores tienen su propio lugar (los 10 que faltan para 100)
        const total = Object.entries(usados).filter(([t]) => t !== TIPO_AVISO_ERRORES).reduce((a, [, n]) => a + n, 0)
        const tope = TOPES[categoria]
        if (total >= totalDiario() || (tope && (usados[categoria] ?? 0) >= tope)) {
            registrarEvento('cupo_correos_agotado', { categoria, total })
            return false
        }
        await trx('envios_correo').insert({ dia, tipo: categoria })
        return true
    })
}

// El tope diario del aviso de errores (services/avisoErrores.js), en la base
// para que sobreviva a los reinicios (Case, M1 del monitoreo). Devuelve el
// número del aviso de hoy (1 a tope) o false si ya salieron todos. Mismo
// candado que reservarCupo.
export const TIPO_AVISO_ERRORES = 'errores'
export async function reservarCupoAvisoErrores(db, tope) {
    const dia = hoyEnParaguay()
    return db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(?)', [LOCK])
        const { n } = await trx('envios_correo').where({ dia, tipo: TIPO_AVISO_ERRORES }).count('* as n').first()
        if (Number(n) >= tope) return false
        await trx('envios_correo').insert({ dia, tipo: TIPO_AVISO_ERRORES })
        return Number(n) + 1
    })
}
