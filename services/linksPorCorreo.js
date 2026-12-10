// Links de un solo uso que van por CORREO al cliente (diciembre de 2026):
// "olvidé mi contraseña" (desde el login o pedido desde el panel) y el link de
// activación. El link se crea con services/activacionUsuario.js (un solo uso,
// HMAC en la base) y se manda con services/correo.js.
//
// El de restablecer NUNCA se devuelve a quien lo pide: ni al cliente en la
// respuesta (iría a quien sepa su correo) ni al operador del panel (podría
// entrar a la cuenta: el riesgo aceptado de la etapa 3, que esto cierra).
// Solo llega a la casilla del cliente.
//
// Revisión de Case:
// - M1: si ya creó su contraseña se decide DENTRO de la transacción, con la
//   fila del usuario bloqueada (la activación también la bloquea): no hay
//   carrera entre "todavía no la creó" y "acaba de crearla".
// - M2 y M3: lo que pide el cliente desde el login tiene una espera de 15
//   minutos entre links y un tope de 5 por día (en la base: sobrevive a los
//   deploys); y el cupo diario de correos se revisa ANTES de crear el link: si
//   no hay cupo, el link anterior (por ejemplo, el que el operador mandó por
//   WhatsApp) sigue sirviendo.
import { crearActivacionUsuario, MOTIVOS } from './activacionUsuario.js'
import { enviarCorreo } from './correo.js'
import { reservarCupo } from './cupoCorreos.js'
import { correoActivacion, correoPasswordCambiada, correoRestablecer } from '../utils/plantillasCorreo.js'

const ESPERA_ENTRE_LINKS_MS = 15 * 60 * 1000
const LINKS_POR_DIA = 5

// Crea el link que corresponde y lo manda: 'restablecer' (1 h) si ya creó su
// contraseña, 'activacion' (72 h) si todavía no.
// - userId: a quién.
// - pedidoPor: 'cliente' (desde el login: espera y tope por día) o 'equipo'
//   (desde el panel, con operadorId; el correo lo dice).
// - exigir: 'activado' (el botón de restablecer del panel) o null.
// Devuelve { estado, tipo, para }, con estado:
//   'enviado' | 'fallo' (no salió el correo) | 'sin_usuario' | 'suspendida' |
//   'sin_activar' (se exigía activado) | 'reciente' | 'tope_diario' | 'sin_cupo' |
//   'no_permitido' (solo en el entorno de prueba: el correo no está en
//   CORREOS_PERMITIDOS, utils/entorno.js; reintentar no sirve)
export async function mandarLinkDeAcceso(db, userId, { pedidoPor, operadorId = null, exigir = null }) {
    const r = await db.transaction(async (trx) => {
        const usuario = await trx('users as u').join('cuentas as c', 'c.id', 'u.cuenta_id')
            .where('u.id', userId).forUpdate('u')
            .first('u.id', 'u.name', 'u.email', 'u.cuenta_id', 'c.estado')
        if (!usuario) return { estado: 'sin_usuario' }
        if (usuario.estado !== 'activa') return { estado: 'suspendida' }
        const yaActivado = Boolean(await trx('login').where({ email: usuario.email }).first('id'))
        if (exigir === 'activado' && !yaActivado) return { estado: 'sin_activar' }

        if (pedidoPor === 'cliente') {
            const ultimo = await trx('activaciones_usuario').where({ user_id: userId }).orderBy('id', 'desc').first('created_at', 'usada_at', 'revocada_at', 'vence_at')
            const vigente = ultimo && !ultimo.usada_at && !ultimo.revocada_at && new Date(ultimo.vence_at) > new Date()
            if (vigente && Date.now() - new Date(ultimo.created_at).getTime() < ESPERA_ENTRE_LINKS_MS) return { estado: 'reciente' }
            const { n } = await trx('activaciones_usuario').where({ user_id: userId })
                .where('created_at', '>', trx.raw("now() - interval '1 day'")).count('* as n').first()
            if (Number(n) >= LINKS_POR_DIA) return { estado: 'tope_diario' }
        }
        // El cupo, antes de tocar el link vigente
        if (!(await reservarCupo(db, pedidoPor === 'cliente' ? 'olvido' : 'panel'))) return { estado: 'sin_cupo' }

        const tipo = yaActivado ? MOTIVOS.restablecer : MOTIVOS.activacion
        const link = await crearActivacionUsuario(trx, usuario.id, operadorId, tipo)
        return { estado: 'listo', tipo, usuario, ...link }
    })
    if (r.estado !== 'listo') return r
    const plantilla = r.tipo === MOTIVOS.restablecer ? correoRestablecer : correoActivacion
    const envio = await enviarCorreo({
        para: r.usuario.email, tipo: r.tipo,
        ...plantilla({ nombre: r.usuario.name, link: r.link, vence: r.vence, pedidoPor }),
    })
    const estado = envio.ok ? 'enviado' : envio.motivo === 'no_permitido' ? 'no_permitido' : 'fallo'
    return { estado, tipo: r.tipo, para: r.usuario.email }
}

// Manda por correo un link de activación que ya existe (el del alta o el de
// "Generar link": el operador lo ve una vez para mandarlo por WhatsApp, y además
// le llega al cliente por correo). Con el cupo de 'panel'.
export async function mandarActivacionExistente(db, usuario, { link, vence }) {
    if (!(await reservarCupo(db, 'panel'))) return { ok: false, motivo: 'sin_cupo' }
    return enviarCorreo({ para: usuario.email, tipo: MOTIVOS.activacion, ...correoActivacion({ nombre: usuario.name, link, vence }) })
}

// "Tu contraseña cambió": después de cambiarla con un link o desde Mi cuenta
// (Case, B9). Si no fue la persona, se entera. Con el cupo de 'seguridad', que
// no tiene tope propio: solo el total del día.
export async function avisarPasswordCambiada(db, usuario, como = 'link') {
    if (!(await reservarCupo(db, 'seguridad'))) return { ok: false, motivo: 'sin_cupo' }
    return enviarCorreo({ para: usuario.email, tipo: 'password_cambiada', ...correoPasswordCambiada({ nombre: usuario.name, cuando: new Date(), como }) })
}
