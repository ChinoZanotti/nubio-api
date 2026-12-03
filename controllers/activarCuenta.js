// Activación de un CLIENTE (panel comercial, etapa 3): las dos rutas públicas
// del link que genera el comercial al dar de alta la cuenta (o cuando el
// cliente olvidó la contraseña).
//   POST /activar-cuenta/ver { token } -> { nombre, email }
//   POST /activar-cuenta { token, password } -> { ok }
//       Crea o reemplaza la contraseña, gasta el link y cierra las sesiones
//       que hubiera (si es un "olvidé mi contraseña", las de quien la tenía).
// Con un link que no sirve, siempre el mismo mensaje.
// Cada vez que se abre un link queda en la auditoría con la IP
// (activacion_cliente_vista), como los de operadores: la ficha avisa si se
// abrió desde más de un lugar (Case, B4).
// Cerrado con los correos (diciembre de 2026): el riesgo que se había aceptado
// en la etapa 3 (Case, A1) era que, con "Generar link", un operador podía
// cambiarle la contraseña a un cliente ya activado y entrar a su cuenta. Ahora
// el panel solo muestra el link de las cuentas SIN activar; para las activadas,
// el link para restablecer va solo al correo del cliente (motivo 'restablecer',
// 1 h), y al cambiarla le llega el aviso "tu contraseña cambió".
// Misma política de contraseñas que el registro (validarPassword +
// revisarFiltrada); después la persona entra por el login de siempre.
import { validarPassword } from '../utils/authValidation.js'
import { revisarFiltrada, MENSAJE_FILTRADA } from '../utils/passwordFiltrada.js'
import { COSTO_BCRYPT } from './register.js'
import { activacionUsuarioVigente } from '../services/activacionUsuario.js'
import { recordar } from '../utils/versionToken.js'
import { registrarError } from '../utils/log.js'
import { registrarEvento } from '../utils/eventos.js'
import { registrarAuditoria, ORIGEN } from '../services/auditoria.js'
import { avisarPasswordCambiada } from '../services/linksPorCorreo.js'

export const LINK_INVALIDO = {
    error: 'Este link ya no sirve: venció o ya se usó. Pedí uno nuevo con «¿Olvidaste tu contraseña?», en el inicio de sesión.',
    codigo: 'link_invalido',
}

export async function handleVerActivacionCuenta(req, res, db) {
    try {
        const activacion = await activacionUsuarioVigente(db, req.body?.token)
        if (!activacion) {
            registrarEvento('activacion_cuenta_invalida', { ip: req.ip })
            return res.status(400).json(LINK_INVALIDO)
        }
        await registrarAuditoria(db, { origen: ORIGEN.app, accion: 'activacion_cliente_vista', cuentaId: activacion.cuenta_id, detalle: { activacion: activacion.id }, ip: req.ip })
        // motivo: 'activacion' (crear la contraseña) o 'restablecer' (olvidó
        // la contraseña): la pantalla cambia los textos
        res.json({ nombre: activacion.name, email: activacion.email, motivo: activacion.motivo })
    } catch (err) {
        registrarError('POST /activar-cuenta/ver', err)
        res.status(500).json({ error: 'Error en el servidor. Probá de nuevo en unos minutos.' })
    }
}

export async function handleActivarCuenta(req, res, db, bcrypt) {
    const { token, password } = req.body ?? {}
    try {
        const activacion = await activacionUsuarioVigente(db, token)
        if (!activacion) {
            registrarEvento('activacion_cuenta_invalida', { ip: req.ip })
            return res.status(400).json(LINK_INVALIDO)
        }
        const errorPassword = typeof password === 'string'
            ? validarPassword(password, { email: activacion.email, name: activacion.name })
            : 'Elegí una contraseña.'
        if (errorPassword) return res.status(400).json({ error: errorPassword, errores: { password: errorPassword } })
        const { filtrada } = await revisarFiltrada(password)
        if (filtrada) return res.status(400).json({ error: MENSAJE_FILTRADA, errores: { password: MENSAJE_FILTRADA } })

        const hash = await bcrypt.hash(password, COSTO_BCRYPT)
        const resultado = await db.transaction(async (trx) => {
            // La fila del usuario, bloqueada: crear un link (panel u "olvidé")
            // también la bloquea, así no hay carrera entre los dos (Case, M1)
            await trx('users').where({ id: activacion.user_id }).forUpdate().first('id')
            const existe = await trx('login').where({ email: activacion.email }).first('id')
            // Un link de ACTIVACIÓN nunca reemplaza una contraseña que ya
            // existe: solo uno de restablecer, que nunca ve un operador. Así,
            // aunque un operador llegara a ver un link de activación de una
            // cuenta ya activada, no le sirve para entrar (Case, M1).
            if (existe && activacion.motivo !== 'restablecer') return { rechazado: true }
            // Gastar el link en la misma sentencia que lo comprueba
            const gastada = await trx('activaciones_usuario')
                .where({ id: activacion.id }).whereNull('usada_at').whereNull('revocada_at').where('vence_at', '>', trx.fn.now())
                .update({ usada_at: trx.fn.now() })
            if (!gastada) return null
            if (existe) await trx('login').where({ email: activacion.email }).update({ hash })
            else await trx('login').insert({ email: activacion.email, hash })
            // Cerrar las sesiones que hubiera (el cliente olvidó la contraseña:
            // si alguien más la tenía, queda afuera)
            const [fila] = await trx('users').where({ id: activacion.user_id }).increment('token_version', 1).returning('token_version')
            // Lo hace el cliente, no un operador: origen 'app' (Case, B7)
            await registrarAuditoria(trx, {
                origen: ORIGEN.app, accion: existe ? 'cliente_cambio_password' : 'cliente_activado', cuentaId: activacion.cuenta_id, ip: req.ip,
                detalle: { motivo: activacion.motivo, link_del_panel: Boolean(activacion.creada_por) },
            })
            return { version: fila.token_version, habiaPassword: Boolean(existe) }
        })
        if (resultado?.rechazado) {
            registrarEvento('activacion_sobre_password_existente', { email: activacion.email, ip: req.ip })
            return res.status(400).json(LINK_INVALIDO)
        }
        if (resultado === null) return res.status(400).json(LINK_INVALIDO)
        recordar(activacion.user_id, resultado.version, { cuentaId: activacion.cuenta_id })
        res.json({ ok: true })
        // Si ya tenía contraseña (la cambió con un link), un aviso a su correo:
        // si no fue la persona, se entera. Después de responder: no la demora.
        if (resultado.habiaPassword) {
            avisarPasswordCambiada(db, { email: activacion.email, name: activacion.name })
                .catch((err) => registrarError('Correo password_cambiada', err))
        }
    } catch (err) {
        registrarError('POST /activar-cuenta', err)
        res.status(500).json({ error: 'Error en el servidor. Probá de nuevo en unos minutos.' })
    }
}
